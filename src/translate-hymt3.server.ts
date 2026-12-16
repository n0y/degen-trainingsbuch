/**
 * Translates AsciiDoc files from German to another language (see TRANSLATIONS in book-layout.ts) with a local Hy-MT3
 * model (llama.cpp via node-llama-cpp), paragraph by paragraph.
 * The segmentation, markup protection and glossary handling are shared with translate-deepseek.server.ts
 * (translate-common.ts). Create a server for a model name with createTranslateServer() (translate-backend.ts).
 *
 * Usage:
 *   const server = new HyMt3TranslateServer({model});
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
import {readTextFile} from "./text-files";
import {
    cleanAnswer,
    contextText,
    DEFAULT_BACKGROUND,
    dryRunSource,
    enforceGlossary,
    fileGlossary,
    formatDuration,
    isHeading,
    LEGACY_ATTRIBUTE,
    languageAttribute,
    loadGlossary,
    markersMatch,
    mergeGlossary,
    needsTranslation,
    preview,
    renderOriginal,
    renderUnit,
    SAVE_INTERVAL_MS,
    segment,
    TEMPERATURES,
    writeFileAtomic,
    type GlossaryEntry,
    type TranslateFileOptions,
    type TranslateResult,
    type TranslationContext,
    type TranslationServer,
    type Unit,
} from "./translate-common";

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

export interface TranslateServerOptions {
    /** Model to use (default FAST). */
    model?: TranslationModel;
    /** Number of attempts per paragraph. */
    retries?: number;
}

type Translator = (prompt: string, temperature: number) => Promise<string>;

interface LoadedModel {
    translate: Translator;
    dispose: () => Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------------------------------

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

export class HyMt3TranslateServer implements TranslationServer {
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
        return dryRunSource(source);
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
