/**
 * Translates an AsciiDoc file from German to US English with a local Hy-MT2 model (llama.cpp via node-llama-cpp).
 *
 * Usage:
 *   npm run translate -- <input.adoc> <output.adoc> [--model <uri-or-path>] [--glossary <file>]
 *                         [--retries <n>] [--limit <n>] [--dry-run] [--no-cache]
 *
 * - The model is downloaded once and cached in ./tmp/translate/<modelname>.
 * - The output file is written continuously while translating, and every translated paragraph is stored in
 *   ./tmp/translate/<modelname>/cache.json. After an abort (Ctrl+C) or a crash, run the same command again to continue;
 *   unchanged paragraphs are taken from the cache. Use --no-cache to translate everything again.
 * - Glossary lines look like `* Fintenfisch -> Parrykeet` (default: repository/de-en.glossarry.adoc).
 * - Markup that must not be touched (include:: lines inside paragraphs, xref targets, URLs, hard line breaks ` +`)
 *   is replaced by numbered markers (§1§) before translation and restored afterwards. If the model loses or
 *   duplicates a marker, the paragraph is retried and finally kept in German (with a warning).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const CACHE_VERSION = "1"; // bump when the prompt or the marker handling changes in a way that invalidates old translations
const SAVE_INTERVAL_MS = 3000;

// The 1.25-bit file (hf:tencent/Hy-MT2-1.8B-1.25bit-GGUF/Hy-MT2-1.8B-1.25Bit.gguf) needs a custom llama.cpp kernel and does not load here.
// const DEFAULT_MODEL = "hf:tencent/Hy-MT2-1.8B-GGUF/Hy-MT2-1.8B-Q4_K_M.gguf";
// const DEFAULT_MODEL = "hf:tencent/Hy-MT2-7B-GGUF/HY-MT2-7B-Q8_0.gguf";
// const DEFAULT_MODEL = "hf:mradermacher/Hy-MT2-30B-A3B-GGUF/Hy-MT2-30B-A3B.Q3_K_S.gguf";
// const DEFAULT_MODEL = "hf:mradermacher/Hy-MT2-30B-A3B-GGUF/Hy-MT2-30B-A3B.Q6_K.gguf";

// Sampling parameters recommended by the model card for the 1.8B and 7B models.
// const SAMPLING = {topP: 0.6, topK: 20, repeatPenalty: 1.05, maxTokens: 4096};

const DEFAULT_MODEL = "hf:mradermacher/Hy-MT2-30B-A3B-GGUF/Hy-MT2-30B-A3B.Q8_0.gguf";
// Sampling parameters recommended by the model card for the 30B-A3B models
const SAMPLING = {topP: 1.0, topK: -1, repeatPenalty: 1.00, maxTokens: 4096};

const FALLBACK_MODEL = DEFAULT_MODEL;
const DEFAULT_GLOSSARY = "repository/de-en.glossarry.adoc";
const TARGET_LANGUAGE = "American English";

const TEMPERATURES = [0.7, 0.3, 0];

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

// ---------------------------------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------------------------------

interface Options {
    input: string;
    output: string;
    model: string;
    glossary: string;
    retries: number;
    limit: number;
    dryRun: boolean;
    noCache: boolean;
}

function parseArgs(argv: string[]): Options {
    const positional: string[] = [];
    const opts = {model: DEFAULT_MODEL, glossary: DEFAULT_GLOSSARY, retries: TEMPERATURES.length, limit: Infinity, dryRun: false, noCache: false};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = () => {
            const value = argv[++i];
            if (value === undefined) throw new Error(`Missing value for ${arg}`);
            return value;
        };
        if (arg === "--model") opts.model = next();
        else if (arg === "--glossary") opts.glossary = next();
        else if (arg === "--retries") opts.retries = Math.max(1, Number(next()));
        else if (arg === "--limit") opts.limit = Number(next());
        else if (arg === "--dry-run") opts.dryRun = true;
        else if (arg === "--no-cache") opts.noCache = true;
        else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}`);
        else positional.push(arg);
    }
    if (positional.length !== 2) {
        throw new Error("Usage: npm run translate -- <input.adoc> <output.adoc> [--model <uri-or-path>] [--glossary <file>] [--retries <n>] [--limit <n>] [--dry-run] [--no-cache]");
    }
    return {input: positional[0], output: positional[1], ...opts};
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
// Translation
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

type Translator = (prompt: string, temperature: number) => Promise<string>;

async function translateUnit(
    unit: Unit,
    glossary: GlossaryEntry[],
    translate: Translator,
    retries: number,
    cache: TranslationCache,
    modelName: string,
): Promise<{text: string | undefined; cached: boolean}> {
    const prompt = buildPrompt(unit, glossary);
    // The prompt contains text, markers and the glossary entries that apply, so it identifies a translation completely.
    const key = crypto.createHash("sha256").update([CACHE_VERSION, modelName, TARGET_LANGUAGE, prompt].join("\0")).digest("hex");
    const hit = cache.get(key);
    if (hit !== undefined && markersMatch(unit, hit)) return {text: hit, cached: true};

    for (let attempt = 0; attempt < retries; attempt++) {
        const temperature = TEMPERATURES[Math.min(attempt, TEMPERATURES.length - 1)];
        const answer = cleanAnswer(await translate(prompt, temperature));
        const plausibleLength = answer.length > 0 && answer.length < unit.text.length * 4 + 40;
        if (plausibleLength && markersMatch(unit, answer)) {
            const text = enforceGlossary(answer, glossary);
            cache.set(key, text);
            return {text, cached: false};
        }
    }
    return {text: undefined, cached: false};
}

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

async function createTranslator(modelUri: string): Promise<{translate: Translator; dispose: () => Promise<void>}> {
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
            "The model could not be loaded. The 1.25-bit and 2-bit Hy-MT2 files need Tencent's STQ kernel, which is not part of the " +
            `llama.cpp build shipped with node-llama-cpp. Use a regular quantization instead, e.g. --model ${FALLBACK_MODEL}`,
        );
    }
    const context = await model.createContext();
    const session = new LlamaChatSession({contextSequence: context.getSequence()});

    return {
        translate: async (prompt, temperature) => {
            session.resetChatHistory();
            return session.prompt(prompt, {
                temperature,
                topP: SAMPLING.topP,
                topK: SAMPLING.topK,
                repeatPenalty: {penalty: SAMPLING.repeatPenalty},
                maxTokens: SAMPLING.maxTokens,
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
// Main
// ---------------------------------------------------------------------------------------------------------------------

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const source = fs.readFileSync(options.input, "utf8");
    const glossary = loadGlossary(options.glossary);
    const chunks = segment(source);
    const units = chunks.filter((c): c is Unit => c.type === "unit" && needsTranslation(c));

    console.log(`Input:    ${options.input}`);
    console.log(`Output:   ${options.output}`);
    console.log(`Glossary: ${glossary.length} entries`);
    console.log(`Units:    ${units.length} to translate`);

    if (options.dryRun) {
        for (const unit of units) console.log(`\n[line ${unit.line}] ${unit.prefix}${unit.text}`);
        // Round trip: putting the untranslated units back together must reproduce the source exactly.
        const roundTrip = chunks.map((c) => (c.type === "raw" ? c.text : renderOriginal(c))).join("\n");
        const identical = roundTrip === source.replace(/\r\n/g, "\n");
        console.log(`\nRound trip identical to source: ${identical}`);
        // Marker restoration: restoring the markers of every unit must give back its source text (ignoring line wrapping).
        const squash = (value: string) => value.replace(/\s+/g, "");
        const broken = units.filter((u) => squash(renderUnit(u, u.text)) !== squash(u.sourceText));
        console.log(`Units whose markers do not restore correctly: ${broken.length}`);
        for (const unit of broken.slice(0, 5)) console.log(`  line ${unit.line}: ${renderUnit(unit, unit.text)}`);
        if (!identical || broken.length > 0) process.exitCode = 1;
        if (!identical) {
            const debugFile = path.resolve("tmp", "translate", "roundtrip.adoc");
            fs.mkdirSync(path.dirname(debugFile), {recursive: true});
            fs.writeFileSync(debugFile, roundTrip, "utf8");
            console.log(`Round trip result written to ${debugFile}`);
        }
        return;
    }

    const modelName = modelDirectoryName(options.model);
    const cache = new TranslationCache(path.resolve("tmp", "translate", modelName, "cache.json"), !options.noCache);
    console.log(`Cache:    ${options.noCache ? "disabled" : `${cache.size} stored paragraphs`}`);

    const {translate, dispose} = await createTranslator(options.model);
    const translations = new Map<Unit, string>();
    let translatedNow = 0;
    let fromCache = 0;
    let failed = 0;
    let interrupted = false;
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
        cache.save();
        writeFileAtomic(options.output, renderAll());
        lastSave = Date.now();
    };

    process.on("SIGINT", () => {
        if (interrupted) process.exit(130);
        interrupted = true;
        console.log("\nInterrupted: finishing the current paragraph, then saving. Press Ctrl+C again to quit immediately.");
    });

    try {
        let done = 0;
        for (const unit of units) {
            if (interrupted || done >= options.limit) break;
            done++;
            const result = await translateUnit(unit, glossary, translate, options.retries, cache, modelName);
            if (result.text === undefined) {
                failed++;
                console.warn(`WARN: line ${unit.line}: markers lost or answer implausible after ${options.retries} attempts, kept German text.`);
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
        await dispose();
    }

    const seconds = Math.round((Date.now() - started) / 1000);
    const remaining = units.length - translations.size - failed;
    console.log(
        `${interrupted ? "Stopped" : "Done"} after ${seconds}s: ${translatedNow} translated, ${fromCache} from cache, ${failed} kept in German` +
        `${remaining > 0 ? `, ${remaining} not yet translated` : ""}. Written to ${options.output}`,
    );
    if (interrupted) {
        console.log("Run the same command again to continue where it stopped.");
        process.exitCode = 130;
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
