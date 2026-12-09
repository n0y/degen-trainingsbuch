/**
 * Translates AsciiDoc files from German to US English with a local Hy-MT model (llama.cpp via node-llama-cpp).
 *
 * Usage:
 *   const server = new TranslateServer({model, glossary});
 *   await server.translateFile("in.adoc", "out.adoc");
 *   await server.translateFile("in2.adoc", "out2.adoc");
 *   await server.dispose();
 *
 * - The model is loaded lazily on the first translation and reused for all following files.
 * - The model is downloaded once and cached in ./tmp/translate/<modelname>.
 * - The output file is written continuously while translating, and every translated paragraph is stored in
 *   ./tmp/translate/<modelname>/cache.json. After an abort or a crash, translate again to continue;
 *   unchanged paragraphs are taken from the cache. Use noCache to translate everything again.
 * - Glossary lines look like `* Fintenfisch -> Parrykeet`.
 * - Markup that must not be touched (include:: lines inside paragraphs, xref targets, URLs, hard line breaks ` +`)
 *   is replaced by numbered markers (§1§) before translation and restored afterwards. If the model loses or
 *   duplicates a marker, the paragraph is retried and finally kept in German (with a warning).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const CACHE_VERSION = "1"; // bump when the prompt or the marker handling changes in a way that invalidates old translations
const SAVE_INTERVAL_MS = 3000;

/**
 * The selectable models (value = model URI). Only these can be used.
 * The 1.25-bit and 2-bit files of the 1.8B model need a custom llama.cpp kernel and do not load here.
 */
export enum TranslationModel {
    FAST = "hf:tencent/Hy-MT3-1.8B-GGUF/Hy-MT3-1.8B-Q4_K_M.gguf",
    MEDIUM = "hf:tencent/Hy-MT3-7B-GGUF/Hy-MT3-7B-Q8_0.gguf",
    LARGE = "hf:mradermacher/Hy-MT2-30B-A3B-GGUF/Hy-MT2-30B-A3B.Q3_K_S.gguf",
    FULL = "hf:mradermacher/Hy-MT2-30B-A3B-GGUF/Hy-MT2-30B-A3B.Q8_0.gguf",
}

export const DEFAULT_MODEL = TranslationModel.FAST;
export const DEFAULT_GLOSSARY = "repository/de-en.glossarry.adoc";
const TARGET_LANGUAGE = "American English";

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
// advertise much more (1.8B: 262144), which would only waste memory.
// The Hy-MT2 pages could not be read when this was written: for LARGE and FULL (still Hy-MT2) the sampling values are
// carried over from the earlier configuration and maxContext is assumed to be the same as for Hy-MT3 (unverified).
const CONFIG_SMALL: ModelConfig = {topP: 0.6, topK: 20, repeatPenalty: 1.05, maxTokens: 4096, maxContext: 8192};
const CONFIG_30B: ModelConfig = {topP: 1.0, topK: 0, repeatPenalty: 1.0, maxTokens: 4096, maxContext: 8192};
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
    if (Object.keys(TranslationModel).includes(key)) return TranslationModel[key as keyof typeof TranslationModel];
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
    source: string; // text as written in the glossary, used in the prompt
    match: string; // normalized term used to find the entry in a text
    target: string;
}

export interface TranslateServerOptions {
    /** Model to use (default FAST). */
    model?: TranslationModel;
    /** Glossary file (`* German -> English` lines). */
    glossary?: string;
    /** Number of attempts per paragraph. */
    retries?: number;
    /** Disable the persistent paragraph cache. */
    noCache?: boolean;
}

export interface TranslateFileOptions {
    /** Translate at most this many paragraphs. */
    limit?: number;
}

export interface TranslateResult {
    translated: number;
    fromCache: number;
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

function normalizeForMatch(value: string): string {
    return value.toLowerCase().replace(/[\s\-\u00ad]/g, "");
}

function loadGlossary(file: string): GlossaryEntry[] {
    if (!fs.existsSync(file)) {
        console.warn(`WARN: glossary ${file} not found, continuing without glossary.`);
        return [];
    }
    const entries: GlossaryEntry[] = [];
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        const m = line.match(/^\s*[*-]\s*(.+?)\s*(?:->|→|:)\s*(.+?)\s*$/);
        if (!m) continue;
        const source = m[1];
        const term = source.replace(/\s*\(.*\)\s*$/, ""); // "Treffer (Kontext Fechtaktion)" -> "Treffer"
        entries.push({source: term, match: normalizeForMatch(term), target: m[2]});
    }
    return entries;
}

function glossaryFor(text: string, glossary: GlossaryEntry[]): GlossaryEntry[] {
    const normalized = normalizeForMatch(text);
    return glossary.filter((entry) => entry.match.length > 0 && normalized.includes(entry.match));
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
const TRANSLATABLE_ATTRIBUTE = /^(:(?:description|keywords):\s*)(.*)$/;
const ATTRIBUTE_OR_BLOCK_LINE = /^(:[^:\s]+:.*|\[[^\]]*\]\s*|image::.*|\|===\s*)$/;
const LIST_ITEM = /^(\s*(?:->|=>|\*+|-|\.+|\d+\.|[a-z]\.)\s+)(.*)$/;
const ADMONITION = /^((?:TIP|NOTE|CAUTION|WARNING|IMPORTANT):\s+)(.*)$/;
const INCLUDE = /^include::.*$/;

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
    result = result.replace(/https?:\/\/[^\s\[\]]+(\[[^\]]*\])?/g, (m) => tokens.add(m, "inline"));
    result = result.replace(/\{[A-Za-z0-9_-]+}/g, (m) => tokens.add(m, "inline"));
    return result;
}

function isParagraphBreak(line: string): boolean {
    return (
        line.trim() === "" ||
        VERBATIM_DELIMITER.test(line) ||
        COMMENT.test(line) ||
        HEADING.test(line) ||
        ATTRIBUTE_OR_BLOCK_LINE.test(line) ||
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

        const listItem = line.match(LIST_ITEM);
        const admonition = line.match(ADMONITION);
        if (listItem) {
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
        for (;;) {
            const hardBreak = /\s\+\s*$/.test(current);
            const body = hardBreak ? current.replace(/\s*\+\s*$/, "") : current;
            text += protectInline(body, tokens);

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
    return [...text.matchAll(/§\s*(\d+)\s*§/g)].map((m) => Number(m[1])).sort((a, b) => a - b);
}

function markersMatch(unit: Unit, translated: string): boolean {
    const expected = unit.tokens.map((t) => t.id).sort((a, b) => a - b);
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

/** The German original as it was in the source (used when a translation cannot be trusted). */
function renderOriginal(unit: Unit): string {
    return unit.sourceText;
}

// ---------------------------------------------------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------------------------------------------------

function buildPrompt(unit: Unit, glossary: GlossaryEntry[]): string {
    const relevant = glossaryFor(unit.text, glossary);
    const parts: string[] = [];
    if (relevant.length > 0) {
        parts.push("Reference the following translations:");
        for (const entry of relevant) parts.push(`${entry.source} translates to ${entry.target}`);
        parts.push("");
    }
    let instruction = `Translate the following text into ${TARGET_LANGUAGE}. Note that you must ONLY output the translated result without any additional explanation.`;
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

// ---------------------------------------------------------------------------------------------------------------------
// Cache and files
// ---------------------------------------------------------------------------------------------------------------------

/** Persistent paragraph cache so that an aborted run can be continued and unchanged paragraphs are never translated twice. */
class TranslationCache {
    private entries: Record<string, string> = {};
    private dirty = false;

    constructor(private readonly file: string, private readonly enabled: boolean) {
        if (enabled && fs.existsSync(file)) {
            try {
                this.entries = JSON.parse(fs.readFileSync(file, "utf8"));
            } catch {
                console.warn(`WARN: cache ${file} is unreadable and will be rebuilt.`);
            }
        }
    }

    get size(): number {
        return Object.keys(this.entries).length;
    }

    get(key: string): string | undefined {
        return this.enabled ? this.entries[key] : undefined;
    }

    set(key: string, value: string): void {
        if (!this.enabled) return;
        this.entries[key] = value;
        this.dirty = true;
    }

    save(): void {
        if (!this.enabled || !this.dirty) return;
        writeFileAtomic(this.file, JSON.stringify(this.entries, null, 1));
        this.dirty = false;
    }
}

function writeFileAtomic(file: string, content: string): void {
    fs.mkdirSync(path.dirname(path.resolve(file)), {recursive: true});
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, content, "utf8");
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

    console.log(`Model: ${modelUri}`);
    console.log(`Cache: ${directory}`);
    const modelPath = await resolveModelFile(modelUri, directory);

    const llama = await getLlama();
    let model;
    try {
        model = await llama.loadModel({modelPath});
    } catch (error) {
        throw new Error(
            `${error instanceof Error ? error.message : error}\n` +
            `The model ${modelUri} could not be loaded. Try a smaller one (e.g. FAST) if memory is the problem.`,
        );
    }
    const context = await model.createContext({contextSize: sampling.maxContext});
    const session = new LlamaChatSession({contextSequence: context.getSequence()});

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

    private readonly glossary: GlossaryEntry[];
    private readonly cache: TranslationCache;
    private loaded: Promise<LoadedModel> | undefined;
    private interrupted = false;

    constructor(options: TranslateServerOptions = {}) {
        this.modelUri = options.model ?? DEFAULT_MODEL;
        this.modelName = modelDirectoryName(this.modelUri);
        this.retries = options.retries ?? TEMPERATURES.length;
        this.glossary = loadGlossary(options.glossary ?? DEFAULT_GLOSSARY);
        this.cache = new TranslationCache(path.resolve("tmp", "translate", this.modelName, "cache.json"), !options.noCache);
        console.log(`Glossary: ${this.glossary.length} entries`);
        console.log(`Cache:    ${options.noCache ? "disabled" : `${this.cache.size} stored paragraphs`}`);
    }

    /** Asks the running translation to stop after the current paragraph. Output and cache are saved. */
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
        const text = fs.readFileSync(source, "utf8");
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
        const squash = (value: string) => value.replace(/\s+/g, "");
        const broken = units.filter((u) => squash(renderUnit(u, u.text)) !== squash(u.sourceText));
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
    async translateFile(source: string, dest: string, options: TranslateFileOptions = {}): Promise<TranslateResult> {
        const limit = options.limit ?? Infinity;
        const text = fs.readFileSync(source, "utf8");
        const chunks = segment(text);
        const units = chunks.filter((c): c is Unit => c.type === "unit" && needsTranslation(c));

        console.log(`Input:    ${source}`);
        console.log(`Output:   ${dest}`);
        console.log(`Units:    ${units.length} to translate`);

        const {translate} = await this.model();
        const translations = new Map<Unit, string>();
        let translatedNow = 0;
        let fromCache = 0;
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
        // Writes the current state (translated paragraphs + German rest) to the output file and saves the cache.
        let lastSave = 0;
        const save = (force: boolean) => {
            if (!force && Date.now() - lastSave < SAVE_INTERVAL_MS) return;
            this.cache.save();
            writeFileAtomic(dest, renderAll());
            lastSave = Date.now();
        };

        try {
            let done = 0;
            for (const unit of units) {
                if (this.interrupted || done >= limit) break;
                done++;
                const result = await this.translateUnit(unit, translate);
                if (result.text === undefined) {
                    failed++;
                    console.warn(`WARN: line ${unit.line}: markers lost or answer implausible after ${this.retries} attempts, kept German text.`);
                } else {
                    translations.set(unit, result.text);
                    if (result.cached) fromCache++;
                    else translatedNow++;
                }
                console.log(`[${done}/${units.length}] line ${unit.line}${result.cached ? " (cached)" : ""}`);
                save(false);
            }
        } finally {
            save(true);
        }

        const seconds = Math.round((Date.now() - started) / 1000);
        const remaining = units.length - translations.size - failed;
        console.log(
            `${this.interrupted ? "Stopped" : "Done"} after ${seconds}s: ${translatedNow} translated, ${fromCache} from cache, ${failed} kept in German` +
            `${remaining > 0 ? `, ${remaining} not yet translated` : ""}. Written to ${dest}`,
        );
        return {translated: translatedNow, fromCache, failed, remaining, interrupted: this.interrupted};
    }

    private model(): Promise<LoadedModel> {
        if (!this.loaded) {
            this.loaded = loadModel(this.modelUri);
            this.loaded.catch(() => (this.loaded = undefined)); // allow a retry after a failed load
        }
        return this.loaded;
    }

    private async translateUnit(unit: Unit, translate: Translator): Promise<{text: string | undefined; cached: boolean}> {
        const prompt = buildPrompt(unit, this.glossary);
        // The prompt contains text, markers and the glossary entries that apply, so it identifies a translation completely.
        const key = crypto.createHash("sha256").update([CACHE_VERSION, this.modelName, TARGET_LANGUAGE, prompt].join("\0")).digest("hex");
        const hit = this.cache.get(key);
        if (hit !== undefined && markersMatch(unit, hit)) return {text: hit, cached: true};

        for (let attempt = 0; attempt < this.retries; attempt++) {
            const temperature = TEMPERATURES[Math.min(attempt, TEMPERATURES.length - 1)];
            const answer = cleanAnswer(await translate(prompt, temperature));
            const plausibleLength = answer.length > 0 && answer.length < unit.text.length * 4 + 40;
            if (plausibleLength && markersMatch(unit, answer)) {
                const text = enforceGlossary(answer, this.glossary);
                this.cache.set(key, text);
                return {text, cached: false};
            }
        }
        return {text: undefined, cached: false};
    }
}
