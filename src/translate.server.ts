/**
 * Translates AsciiDoc files from German to another language (see TRANSLATIONS in book-layout.ts) with a local Hy-MT
 * model (llama.cpp via node-llama-cpp).
 *
 * Usage:
 *   const server = new TranslateServer({model});
 *   await server.translateFile("in.adoc", "out.adoc", {target: ENGLISH});
 *   await server.translateFile("in2.adoc", "out2.adoc", {target: UKRAINIAN});
 *   await server.dispose();
 *
 * - The model is loaded lazily on the first translation and reused for all following files and languages.
 * - The model is downloaded once and cached in ./tmp/translate/<modelname>.
 * - The output file is written continuously while translating. There is no paragraph cache: translating a file
 *   again starts from the beginning.
 * - Glossary lines look like `* Fintenfisch -> Parrykeet`. The glossary file belongs to the target language. All entries
 *   are always given to the model. Additional entries for one file can be set with the AsciiDoc attribute
 *   `:translate-glossary-<code>: German -> Target` (<code> is the code of the target language, e.g. en or ua; may occur
 *   several times; overrides a global entry for the same German term). These lines are copied unchanged.
 * - Every paragraph is translated with context: a background text (default DEFAULT_BACKGROUND, can be set per file and
 *   language with the AsciiDoc attribute `:translate-background-<code>: <text>`), the translated heading of the current
 *   section and the translation of the previous paragraph. The `:translate-background-<code>:` line itself is copied unchanged.
 * - The former attributes without language suffix (`:translate-glossary:`, `:translate-background:`) are not used any
 *   more. They cause a warning.
 * - Markup that must not be touched (include:: lines inside paragraphs, xref targets, URLs, hard line breaks ` +`)
 *   is replaced by numbered markers (§1§) before translation and restored afterwards. If the model loses or
 *   duplicates a marker, the paragraph is retried and finally kept in German (with a warning).
 */
import fs from "node:fs";
import path from "node:path";
import type {TranslationComponent} from "./book-layout";
import {readTextFile, toLf} from "./text-files";

const SAVE_INTERVAL_MS = 3000;

/**
 * The selectable models (value = model URI). Only these can be used.
 * The 1.25-bit and 2-bit files of the 1.8B model need a custom llama.cpp kernel and do not load here.
 */
export enum TranslationModel {
    FAST = "hf:tencent/Hy-MT3-1.8B-GGUF/Hy-MT3-1.8B-Q4_K_M.gguf",
    MEDIUM = "hf:tencent/Hy-MT3-7B-GGUF/Hy-MT3-7B-Q8_0.gguf",
    LARGE = "hf:tencent/Hy-MT3-30B-A3B-GGUF/Hy-MT3-30B-A3B-Q4_K_M.gguf",
    FULL = "hf:tencent/Hy-MT3-30B-A3B-GGUF/Hy-MT3-30B-A3B-Q8_0.gguf",
}

export const DEFAULT_MODEL = TranslationModel.FAST;
/** The part of a translated component that the server needs: code, language name for the prompt and glossary file. */
export type TranslationTarget = Pick<TranslationComponent, "code" | "languageName" | "glossary">;
/** Used when a file has no ":translate-background-<code>:" attribute. */
export const DEFAULT_BACKGROUND =
    "Optimistic, Athlete Centric, Coach-Sceptic, exact on science, Hands-On, General Sports terms, " +
    "Epee Fencing terms, sports training terms, Ecological Dynamics, DST, CLA, Differential Learning, RLD, Nonlinear Pedagogy, " +
    "Simplification by Constraints, Embodied Cognition, Direct Learning";
/** Attributes of the old form without language suffix, they are ignored (with a warning). */
const LEGACY_ATTRIBUTE = /^:translate-(?:glossary|background):/m;

/** Regex for the per-language attribute `:translate-<name>-<code>: value` (group 1 = value). */
function languageAttribute(name: "glossary" | "background", code: string, flags: string): RegExp {
    return new RegExp(`^:translate-${name}-${code}:[ \\t]*(.*?)[ \\t]*$`, flags);
}
const MAX_CONTEXT_CHARS = 600; // limit for the previous paragraph that is given as context

interface Sampling {
    topP: number; // 1 = disabled
    topK: number; // 0 = disabled
    repeatPenalty: number; // 1 = disabled
    maxTokens: number;
}

interface ModelConfig extends Sampling {
    /** Context size (prompt + answer) in tokens. Prompt and maxTokens must fit into it. */
    maxContext: number;
}

// Inference parameters recommended on https://huggingface.co/tencent/Hy-MT3-1.8B ("Inference and Deployment",
// identical on the Hy-MT3-7B and Hy-MT3-30B-A3B pages). They differ between the dense models (1.8B, 7B) and the
// 30B-A3B mixture-of-experts model. The model cards recommend max_context 8192 for all Hy-MT3 models; the GGUF files
// advertise much more (1.8B: 262144). Here the context is limited to 4096 tokens because that is all that fits into the
// VRAM of the development machine. Prompt (background, context, paragraph) and answer must fit into it together, so
// maxTokens is 2048 instead of the recommended 4096.
const CONFIG_SMALL: ModelConfig = {topP: 0.6, topK: 20, repeatPenalty: 1.05, maxTokens: 2048, maxContext: 4096};
const CONFIG_30B: ModelConfig = {topP: 1.0, topK: 0, repeatPenalty: 1.0, maxTokens: 2048, maxContext: 4096};
const MODEL_CONFIG: Record<TranslationModel, ModelConfig> = {
    [TranslationModel.FAST]: CONFIG_SMALL,
    [TranslationModel.MEDIUM]: CONFIG_SMALL,
    [TranslationModel.LARGE]: CONFIG_30B,
    [TranslationModel.FULL]: CONFIG_30B,
};

/** The first attempt uses the recommended temperature 0.7 for all models; retries get more conservative. */
export const TEMPERATURES = [0.7, 0.3, 0];

/** Resolves a model name (FAST, MEDIUM, LARGE, FULL; case-insensitive) to the enum value. */
export function parseTranslationModel(name: string): TranslationModel {
    const key = name.toUpperCase();
    const entry = Object.entries(TranslationModel).find(([modelName]) => modelName === key);
    if (entry) return entry[1];
    throw new Error(`Unknown model "${name}". Choose one of: ${Object.keys(TranslationModel).join(", ")}`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------------------------------

type TokenKind = "inline" | "block" | "br";

interface Token {
    id: number;
    raw: string;
    kind: TokenKind;
}

interface RawChunk {
    type: "raw";
    text: string;
}

interface Unit {
    type: "unit";
    line: number; // 1-based line of the first source line
    prefix: string; // heading marker, list marker, attribute name, indentation, ...
    text: string; // text with markers, this is what is sent to the model
    suffix: string; // trailing " +" (hard break at the end of a unit)
    tokens: Token[];
    sourceText: string; // the unit exactly as it appears in the source file (all lines)
}

type Chunk = RawChunk | Unit;

interface GlossaryEntry {
    source: string; // German term, used to replace untouched terms in the translation
    label: string; // German text as written in the glossary (may contain a hint in parentheses), used in the prompt
    target: string;
}

export interface TranslateServerOptions {
    /** Model to use (default FAST). */
    model?: TranslationModel;
    /** Number of attempts per paragraph. */
    retries?: number;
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

type Translator = (prompt: string, temperature: number) => Promise<string>;

interface LoadedModel {
    translate: Translator;
    dispose: () => Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Glossary
// ---------------------------------------------------------------------------------------------------------------------

/** Parses `German -> English` (a leading list marker `*` or `-` is optional). */
function parseGlossaryLine(line: string): GlossaryEntry | undefined {
    const m = line.match(/^\s*(?:[*-]\s*)?(.+?)\s*(?:->|→|:)\s*(.+?)\s*$/);
    if (!m) return undefined;
    const label = m[1];
    const source = label.replace(/\s*\(.*\)\s*$/, ""); // "Treffer (Kontext Fechtaktion)" -> "Treffer"
    return {source, label, target: m[2]};
}

function loadGlossary(file: string): GlossaryEntry[] {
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
function fileGlossary(text: string, code: string): GlossaryEntry[] {
    const entries: GlossaryEntry[] = [];
    for (const m of text.matchAll(languageAttribute("glossary", code, "gm"))) {
        const entry = parseGlossaryLine(m[1]);
        if (entry) entries.push(entry);
        else console.warn(`WARN: ignoring malformed :translate-glossary-${code}: "${m[1]}" (expected "German -> Target").`);
    }
    return entries;
}

/** The entries of the file take precedence over global entries for the same German term. */
function mergeGlossary(global: GlossaryEntry[], local: GlossaryEntry[]): GlossaryEntry[] {
    const overridden = new Set(local.map((entry) => entry.source.toLowerCase()));
    return [...global.filter((entry) => !overridden.has(entry.source.toLowerCase())), ...local];
}

/** Replaces German glossary terms that the model left untouched (e.g. a product name). */
function enforceGlossary(text: string, glossary: GlossaryEntry[]): string {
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

const VERBATIM_DELIMITER = /^(-{4,}|\.{4,}|\+{4,}|\/{4,}|`{3,})\s*$/;
const COMMENT = /^\/\//;
const HEADING = /^(=+\s+)(.*)$/;
// Attributes whose value is translated: description, keywords, uebung-group and every attribute whose name starts with "translatable-".
const TRANSLATABLE_ATTRIBUTE = /^(:(?:description|keywords|uebung-group|translatable-[\w-]+):\s*)(.*)$/;
// Lines that are copied unchanged and always end a paragraph: attributes, block attributes, images, table and block
// delimiters (|===, ____ quote, ==== example, **** sidebar, -- open block) and a lone "+" (list continuation).
const ATTRIBUTE_OR_BLOCK_LINE = /^(:[^:\s]+:.*|\[[^\]]*\]\s*|image::.*|\|={3,}\s*|_{4,}\s*|={4,}\s*|\*{4,}\s*|--\s*|\+\s*)$/;
const LIST_ITEM = /^(\s*(?:->|=>|\*+|-|\.+|\d+\.|[a-z]\.)\s+)(.*)$/;
const ADMONITION = /^((?:TIP|NOTE|CAUTION|WARNING|IMPORTANT):\s+)(.*)$/;
const INCLUDE = /^include::.*$/;
/** Block title: ".Title" (no space after the dot, otherwise it is an ordered list item). */
const BLOCK_TITLE = /^(\.)(?=[^\s.])(.*)$/;
/** Start of a table cell line: "|cell", "a|cell", "2+|cell". The table delimiter "|===" is not a cell. */
const TABLE_CELL = /^((?:\d+(?:\.\d+)?[+*]|\.\d+\+)?[adehlmsv]?\|)(?!==)(.*)$/;

class TokenBuilder {
    readonly tokens: Token[] = [];

    add(raw: string, kind: TokenKind): string {
        const id = this.tokens.length + 1;
        this.tokens.push({id, raw, kind});
        return `§${id}§`;
    }
}

/** Protects inline markup that must survive the translation unchanged. */
function protectInline(text: string, tokens: TokenBuilder): string {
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
function protectCells(text: string, tokens: TokenBuilder): string {
    let result = "";
    text.split(/(?<!\\)\|/).forEach((part, index) => {
        if (index > 0) result += tokens.add("|", "inline");
        result += protectInline(part, tokens);
    });
    return result;
}

function isParagraphBreak(line: string): boolean {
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

function segment(source: string): Chunk[] {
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

function makeUnit(line: number, prefix: string, text: string, suffix: string, tokens: TokenBuilder, sourceText: string): Unit {
    return {type: "unit", line, prefix, text: text.replace(/[ \t]{2,}/g, " ").trim(), suffix, tokens: tokens.tokens, sourceText};
}

function needsTranslation(unit: Unit): boolean {
    return /\p{L}{2,}/u.test(unit.text.replace(/§\d+§/g, " "));
}

// ---------------------------------------------------------------------------------------------------------------------
// Marker handling
// ---------------------------------------------------------------------------------------------------------------------

function markerIds(text: string): number[] {
    return [...text.matchAll(/§\s*(\d+)\s*§/g)].map((m) => Number(m[1])).toSorted((a, b) => a - b);
}

function markersMatch(unit: Unit, translated: string): boolean {
    const expected = unit.tokens.map((t) => t.id).toSorted((a, b) => a - b);
    const actual = markerIds(translated);
    return expected.length === actual.length && expected.every((id, index) => id === actual[index]);
}

function restoreTokens(unit: Unit, translated: string): string {
    let text = translated.replace(/§\s*(\d+)\s*§/g, "§$1§");
    for (const token of unit.tokens) {
        const marker = `§${token.id}§`;
        if (token.kind === "inline") text = text.replace(marker, () => token.raw);
        else if (token.kind === "br") text = text.replace(new RegExp(`[ \\t]*${marker}[ \\t]*`), () => token.raw);
        else text = text.replace(new RegExp(`[ \\t]*${marker}[ \\t]*`), () => `\n${token.raw}\n`);
    }
    return text.replace(/\n{2,}/g, "\n").replace(/\n+$/, "");
}

function renderUnit(unit: Unit, translated: string): string {
    return unit.prefix + restoreTokens(unit, translated) + unit.suffix;
}

/** Removes all whitespace, used to compare texts independent of the line wrapping. */
function squashWhitespace(value: string): string {
    return value.replace(/\s+/g, "");
}

/** The German original as it was in the source (used when a translation cannot be trusted). */
function renderOriginal(unit: Unit): string {
    return unit.sourceText;
}

// ---------------------------------------------------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------------------------------------------------

/** Context that is given to the model together with a paragraph. */
interface TranslationContext {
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
function contextText(translated: string): string {
    const plain = translated.replace(/§\s*\d+\s*§/g, " ").replace(/\s+/g, " ").trim();
    return plain.length > MAX_CONTEXT_CHARS ? `…${plain.slice(-MAX_CONTEXT_CHARS)}` : plain;
}

function isHeading(unit: Unit): boolean {
    return /^=+\s+$/.test(unit.prefix);
}

function buildPrompt(unit: Unit, context: TranslationContext): string {
    const parts: string[] = [];
    if (context.glossary.length > 0) {
        parts.push("Reference the following translations:");
        for (const entry of context.glossary) parts.push(`${entry.label} translates to ${entry.target}`);
        parts.push("");
    }
    parts.push("[Background Information]");
    parts.push(context.background);
    if (context.section) parts.push(`Current section: ${context.section}`);
    if (context.previous) parts.push(`The previous paragraph has already been translated as follows (context only, do not output it): ${context.previous}`);
    parts.push("");
    let instruction = `Please translate the following text into ${context.languageName}, taking the provided background information into consideration. Note that you must ONLY output the translated result of the text below without any additional explanation.`;
    instruction += " The text is AsciiDoc: keep the markup characters (*bold*, _italic_, `monospace`) around the same words.";
    if (unit.tokens.length > 0) {
        instruction += " Keep every marker of the form §<number>§ exactly as it is, exactly once each, at the matching place in the sentence. Do not translate, remove, merge or renumber the markers.";
    }
    parts.push(`${instruction}:`);
    parts.push("");
    parts.push(unit.text);
    return parts.join("\n");
}

function cleanAnswer(answer: string): string {
    return answer.trim().replace(/\s*\n\s*/g, " ");
}

/** Shortened single-line text for progress output. */
function preview(text: string, maxLength = 70): string {
    const plain = text.replace(/§\s*\d+\s*§/g, "").replace(/\s+/g, " ").trim();
    return plain.length > maxLength ? `${plain.slice(0, maxLength - 1)}…` : plain;
}

function formatDuration(seconds: number): string {
    const total = Math.max(0, Math.round(seconds));
    if (total < 60) return `${total}s`;
    const minutes = Math.floor(total / 60);
    if (minutes < 60) return `${minutes}min ${total % 60}s`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}min`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------------------------------

function writeFileAtomic(file: string, content: string): void {
    fs.mkdirSync(path.dirname(path.resolve(file)), {recursive: true});
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, toLf(content), "utf8");
    fs.renameSync(temporary, file);
}

function modelDirectoryName(modelUri: string): string {
    if (fs.existsSync(modelUri)) return path.basename(modelUri).replace(/\.gguf$/i, "");
    // "hf:user/repo/file.gguf" -> "file", "hf:user/repo:quant" -> "repo-quant"
    const [location, quant] = modelUri.replace(/^hf:/, "").split("?")[0].split(":");
    const name = path.posix.basename(location).replace(/\.gguf$/i, "") || "model";
    return quant ? `${name}-${quant}` : name;
}

async function loadModel(modelUri: TranslationModel): Promise<LoadedModel> {
    const sampling = MODEL_CONFIG[modelUri];
    const {getLlama, LlamaChatSession, resolveModelFile} = await import("node-llama-cpp");

    const directory = path.resolve("tmp", "translate", modelDirectoryName(modelUri));
    fs.mkdirSync(directory, {recursive: true});

    console.log(`Model:    ${modelUri}`);
    console.log(`Models:   ${directory}`);
    console.log("Next:     check for the model file (it is downloaded on first use, ~1-30 GB depending on the model) ...");
    const modelPath = await resolveModelFile(modelUri, directory);

    console.log(`Loading:  ${path.basename(modelPath)} into memory, context ${sampling.maxContext} tokens (can take a while) ...`);
    const loadStarted = Date.now();
    const llama = await getLlama();
    let model;
    try {
        model = await llama.loadModel({modelPath});
    } catch (error) {
        throw new Error(
            `${error instanceof Error ? error.message : String(error)}\n` +
            `The model ${modelUri} could not be loaded. Try a smaller one (e.g. FAST) if memory is the problem.`,
            {cause: error},
        );
    }
    const context = await model.createContext({contextSize: sampling.maxContext});
    const session = new LlamaChatSession({contextSequence: context.getSequence()});
    console.log(`Ready:    model loaded in ${((Date.now() - loadStarted) / 1000).toFixed(1)}s`);

    return {
        translate: async (prompt, temperature) => {
            session.resetChatHistory();
            return session.prompt(prompt, {
                temperature,
                topP: sampling.topP,
                topK: sampling.topK,
                repeatPenalty: sampling.repeatPenalty === 1 ? false : {penalty: sampling.repeatPenalty},
                maxTokens: sampling.maxTokens,
            });
        },
        dispose: async () => {
            await context.dispose();
            await model.dispose();
            await llama.dispose();
        },
    };
}

// ---------------------------------------------------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------------------------------------------------

export class TranslateServer {
    readonly modelUri: TranslationModel;
    readonly modelName: string;
    readonly retries: number;

    private readonly glossaries = new Map<string, GlossaryEntry[]>();
    private loaded: Promise<LoadedModel> | undefined;
    private interrupted = false;

    constructor(options: TranslateServerOptions = {}) {
        this.modelUri = options.model ?? DEFAULT_MODEL;
        this.modelName = modelDirectoryName(this.modelUri);
        this.retries = options.retries ?? TEMPERATURES.length;
    }

    /** Global glossary of a file, loaded once per file. */
    private globalGlossary(file: string): GlossaryEntry[] {
        let entries = this.glossaries.get(file);
        if (!entries) {
            entries = loadGlossary(file);
            this.glossaries.set(file, entries);
        }
        return entries;
    }

    /** Asks the running translation to stop after the current paragraph. The output is saved. */
    interrupt(): void {
        this.interrupted = true;
    }

    /** Releases the model. The server can be used again afterwards (the model is reloaded on demand). */
    async dispose(): Promise<void> {
        const loaded = this.loaded;
        this.loaded = undefined;
        if (loaded) await (await loaded).dispose();
    }

    /**
     * Checks the segmentation of a file without loading a model: prints the units to translate and verifies that
     * the source can be reproduced exactly. Returns true if everything is fine.
     */
    dryRun(source: string): boolean {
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

    /** Translates one AsciiDoc file. The destination is written continuously while translating. */
    async translateFile(source: string, dest: string, options: TranslateFileOptions): Promise<TranslateResult> {
        const limit = options.limit ?? Infinity;
        const {target} = options;
        const text = readTextFile(source);
        const chunks = segment(text);
        const units = chunks.filter((c): c is Unit => c.type === "unit" && needsTranslation(c));

        console.log(`Input:    ${source}`);
        console.log(`Output:   ${dest} (${target.languageName})`);
        console.log(`Units:    ${units.length} to translate${Number.isFinite(limit) ? ` (limited to ${limit})` : ""}`);
        if (LEGACY_ATTRIBUTE.test(text)) {
            console.warn(`WARN: ${source} uses :translate-glossary: or :translate-background: without language. They are ignored, use :translate-glossary-${target.code}: / :translate-background-${target.code}:.`);
        }

        const fileBackground = text.match(languageAttribute("background", target.code, "m"))?.[1];
        const localGlossary = fileGlossary(text, target.code);
        const globalGlossary = this.globalGlossary(options.glossary ?? target.glossary);
        console.log(`Context:  ${fileBackground ? `background from :translate-background-${target.code}:` : "default background"}, ${globalGlossary.length} global + ${localGlossary.length} file glossary entries`);
        const context: TranslationContext = {
            languageName: target.languageName,
            background: fileBackground || DEFAULT_BACKGROUND,
            glossary: mergeGlossary(globalGlossary, localGlossary),
        };
        console.log(`Next:     load the model if needed, then translate paragraph by paragraph (output is saved every ${SAVE_INTERVAL_MS / 1000}s).`);

        const {translate} = await this.model();
        const translations = new Map<Unit, string>();
        let translatedNow = 0;
        let failed = 0;
        const started = Date.now();

        const renderAll = () =>
            chunks
                .map((chunk) => {
                    if (chunk.type === "raw") return chunk.text;
                    const translated = translations.get(chunk);
                    return translated === undefined ? renderOriginal(chunk) : renderUnit(chunk, translated);
                })
                .join("\n");
        // Writes the current state (translated paragraphs + German rest) to the output file.
        let lastSave = 0;
        const save = (force: boolean) => {
            if (!force && Date.now() - lastSave < SAVE_INTERVAL_MS) return;
            writeFileAtomic(dest, renderAll());
            lastSave = Date.now();
        };

        try {
            let done = 0;
            const total = Math.min(units.length, limit);
            for (const unit of units) {
                if (this.interrupted || done >= limit) break;
                done++;
                console.log(`[${done}/${total}] line ${unit.line}: ${preview(unit.text)}`);
                const unitStarted = Date.now();
                const translation = await this.translateUnit(unit, translate, context);
                if (translation === undefined) {
                    failed++;
                    console.warn(`          WARN: no usable translation after ${this.retries} attempts, kept the German text.`);
                } else {
                    translations.set(unit, translation);
                    translatedNow++;
                    context.previous = contextText(translation);
                    if (isHeading(unit)) context.section = context.previous;
                }
                const unitSeconds = (Date.now() - unitStarted) / 1000;
                const averageSeconds = (Date.now() - started) / 1000 / done;
                console.log(`          ${translation === undefined ? "failed" : "done"} in ${unitSeconds.toFixed(1)}s, about ${formatDuration(averageSeconds * (total - done))} left`);
                save(false);
            }
        } finally {
            if (this.interrupted) console.log("Saving the translated part before stopping ...");
            save(true);
        }

        const seconds = Math.round((Date.now() - started) / 1000);
        const remaining = units.length - translations.size - failed;
        console.log(
            `${this.interrupted ? "Stopped" : "Done"} after ${formatDuration(seconds)}: ${translatedNow} translated, ${failed} kept in German` +
            `${remaining > 0 ? `, ${remaining} not yet translated` : ""}. Written to ${dest}`,
        );
        return {translated: translatedNow, failed, remaining, interrupted: this.interrupted};
    }

    private model(): Promise<LoadedModel> {
        if (!this.loaded) {
            this.loaded = loadModel(this.modelUri);
            this.loaded.catch(() => (this.loaded = undefined)); // allow a retry after a failed load
        }
        return this.loaded;
    }

    private async translateUnit(unit: Unit, translate: Translator, context: TranslationContext): Promise<string | undefined> {
        const prompt = buildPrompt(unit, context);
        for (let attempt = 0; attempt < this.retries; attempt++) {
            const temperature = TEMPERATURES[Math.min(attempt, TEMPERATURES.length - 1)];
            const answer = cleanAnswer(await translate(prompt, temperature));
            const plausibleLength = answer.length > 0 && answer.length < unit.text.length * 4 + 40;
            if (plausibleLength && markersMatch(unit, answer)) return enforceGlossary(answer, context.glossary);
            const reason = plausibleLength ? "markers lost, duplicated or changed" : "answer empty or implausibly long";
            if (attempt + 1 < this.retries) {
                const nextTemperature = TEMPERATURES[Math.min(attempt + 1, TEMPERATURES.length - 1)];
                console.log(`          attempt ${attempt + 1}/${this.retries}: ${reason}, trying again (temperature ${nextTemperature})`);
            } else {
                console.log(`          attempt ${attempt + 1}/${this.retries}: ${reason}`);
            }
        }
        return undefined;
    }
}
