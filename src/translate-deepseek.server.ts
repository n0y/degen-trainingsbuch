/**
 * Translates AsciiDoc files from German to another language (see TRANSLATIONS in book-layout.ts) with DeepSeek V4.1
 * Flash through the OpenRouter API. Counterpart of translate-hymt3.server.ts (local model); segmentation, markup
 * protection (§1§ markers) and glossary handling are shared (translate-common.ts).
 *
 * Usage:
 *   const server = new DeepseekTranslateServer({reasoning: "low"});
 *   await server.translateFile("in.adoc", "out.adoc", {target: ENGLISH});
 *   await server.dispose(); // prints the token and cost summary of the run
 *
 * - The API key is read from the environment variable OPENROUTER_API_KEY. If it is not set, the git-ignored file
 *   ".env" in the working directory is loaded (OPENROUTER_API_KEY=<key>).
 * - Paragraphs are not translated one by one but in chunks: paragraphs are collected until the German text has
 *   CHUNK_CHARS characters (a heading is never the last paragraph of a chunk). Each paragraph of a chunk starts with a
 *   delimiter line ⟦P<n>⟧ or ⟦P<n>|<kind>⟧; the answer must repeat the delimiters. The kind (heading, list item,
 *   table cell, ...) only tells the model what the paragraph is.
 * - Context of a chunk: background text (:translate-background-<code>:), the whole glossary (global entries plus
 *   :translate-glossary-<code>: entries of the file), the translated heading of the current section and the tail of
 *   the previous translated chunk. The static part (rules, background, glossary) is the system prompt and is identical
 *   for all chunks of a file, so the provider can cache it.
 * - A chunk is accepted paragraph by paragraph (delimiters complete and in order, §n§ markers intact). Paragraphs that
 *   are not accepted are requested again one by one with a lower temperature (see TEMPERATURES). After that
 *   they are kept in German (with a warning). An answer that was cut off (finish_reason "length") is never used.
 * - Budget: the OpenRouter credit limit of the API key is the hard stop. Insufficient credits (HTTP 402), a rejected
 *   key or a rejected request abort the run (the translated part of the file is saved); temporary errors (429, 5xx,
 *   network) are retried with a pause.
 * - The provider is restricted to fp8 quantization and sorted by price; reasoning effort is configurable
 *   (default "low", the model reasons by default with "high").
 */
import fs from "node:fs";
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

export const DEEPSEEK_MODEL_ID = "deepseek/deepseek-v4.1-flash";
const API_URL = "https://openrouter.ai/api/v1/chat/completions";
/** Upper limit for prompt-independent output (answer + reasoning). Only generated tokens are billed. */
const MAX_TOKENS = 20000;
/** A chunk is closed as soon as its German paragraphs have at least this many characters. */
export const CHUNK_CHARS = 4000;
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const HTTP_ATTEMPTS = 5;
const MAX_PAUSE_MS = 60_000;
const SEED = 42;

/** Reasoning efforts that the model supports (OpenRouter model list). */
export const REASONING_EFFORTS = ["none", "low", "high", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
export const DEFAULT_REASONING: ReasoningEffort = "low";

/** Resolves a reasoning effort name (case-insensitive). */
export function parseReasoningEffort(name: string): ReasoningEffort {
    const effort = REASONING_EFFORTS.find((candidate) => candidate === name.toLowerCase());
    if (effort) return effort;
    throw new Error(`Unknown reasoning effort "${name}". Choose one of: ${REASONING_EFFORTS.join(", ")}`);
}

export interface DeepseekServerOptions {
    /** Number of attempts per paragraph. */
    retries?: number;
    /** Reasoning effort of the model (default "low"). */
    reasoning?: ReasoningEffort;
}

// ---------------------------------------------------------------------------------------------------------------------
// OpenRouter API
// ---------------------------------------------------------------------------------------------------------------------

/** The request cannot succeed by trying again (key, credits, request); the run is aborted. */
class ApiError extends Error {}

interface ChatResponse {
    choices?: {message?: {content?: string | null}; finish_reason?: string | null}[];
    error?: {message?: string; code?: number | string};
    usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        cost?: number;
        prompt_tokens_details?: {cached_tokens?: number};
        completion_tokens_details?: {reasoning_tokens?: number};
    };
}

interface Usage {
    requests: number;
    promptTokens: number;
    cachedTokens: number;
    completionTokens: number;
    reasoningTokens: number;
    cost: number;
}

interface ChatResult {
    content: string;
    finishReason: string;
    usage: Omit<Usage, "requests">;
}

interface ChatMessage {
    role: "system" | "user";
    content: string;
}

function emptyUsage(): Usage {
    return {requests: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, reasoningTokens: 0, cost: 0};
}

/** Reads OPENROUTER_API_KEY from the environment or from the file ".env" (never printed). */
function loadApiKey(): string {
    if (!process.env.OPENROUTER_API_KEY && fs.existsSync(".env")) process.loadEnvFile(".env");
    const key = process.env.OPENROUTER_API_KEY?.trim();
    if (!key) {
        throw new ApiError("OPENROUTER_API_KEY is not set. Put OPENROUTER_API_KEY=<key> into the (git-ignored) file .env in the repository root or into the environment.");
    }
    return key;
}

function sleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Pause before the next attempt: the Retry-After header of the server or exponential backoff. */
function pauseBeforeRetry(attempt: number, response?: Response): number {
    const retryAfter = Number(response?.headers.get("retry-after"));
    if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, MAX_PAUSE_MS);
    return Math.min(2 ** attempt * 1000, MAX_PAUSE_MS);
}

/** One chat completion. Temporary errors are retried, permanent ones throw an ApiError. */
async function chat(apiKey: string, messages: ChatMessage[], temperature: number, reasoning: ReasoningEffort): Promise<ChatResult> {
    const body = JSON.stringify({
        model: DEEPSEEK_MODEL_ID,
        messages,
        temperature,
        max_tokens: MAX_TOKENS,
        seed: SEED,
        reasoning: {effort: reasoning},
        provider: {quantizations: ["fp8"], require_parameters: true, sort: "price", allow_fallbacks: true},
        usage: {include: true},
    });

    for (let attempt = 1; ; attempt++) {
        let response: Response | undefined;
        let problem: string;
        try {
            response = await fetch(API_URL, {
                method: "POST",
                headers: {Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json"},
                body,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            const text = await response.text();
            if (response.ok) {
                const json: ChatResponse = JSON.parse(text);
                if (!json.error) return toChatResult(json);
                problem = `API error ${json.error.code ?? ""}: ${json.error.message ?? "unknown"}`;
            } else {
                problem = `HTTP ${response.status}: ${text.slice(0, 300)}`;
                const temporary = response.status === 408 || response.status === 429 || response.status >= 500;
                if (response.status === 402) throw new ApiError(`OpenRouter reports insufficient credits or a reached key limit (${problem}). Increase the limit and run the command again.`);
                if (!temporary) throw new ApiError(`OpenRouter rejected the request (${problem})`);
            }
        } catch (error) {
            if (error instanceof ApiError) throw error;
            problem = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        }
        if (attempt >= HTTP_ATTEMPTS) throw new ApiError(`OpenRouter request failed ${HTTP_ATTEMPTS} times, last problem: ${problem}`);
        const pause = pauseBeforeRetry(attempt, response);
        console.warn(`          WARN: ${problem} - attempt ${attempt}/${HTTP_ATTEMPTS}, next attempt in ${Math.round(pause / 1000)}s`);
        await sleep(pause);
    }
}

function toChatResult(json: ChatResponse): ChatResult {
    const choice = json.choices?.[0];
    const usage = json.usage;
    return {
        content: choice?.message?.content ?? "",
        finishReason: choice?.finish_reason ?? "unknown",
        usage: {
            promptTokens: usage?.prompt_tokens ?? 0,
            cachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
            completionTokens: usage?.completion_tokens ?? 0,
            reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens ?? 0,
            cost: usage?.cost ?? 0,
        },
    };
}

function formatUsage(usage: Omit<Usage, "requests">): string {
    return (
        `${usage.promptTokens} tokens in (${usage.cachedTokens} cached), ${usage.completionTokens} out ` +
        `(${usage.reasoningTokens} reasoning), cost $${usage.cost.toFixed(5)}`
    );
}

// ---------------------------------------------------------------------------------------------------------------------
// Chunks and prompt
// ---------------------------------------------------------------------------------------------------------------------

/** Groups the paragraphs into chunks of at least CHUNK_CHARS characters. A heading is never the last paragraph of a chunk. */
export function groupUnits(units: Unit[]): Unit[][] {
    const groups: Unit[][] = [];
    let current: Unit[] = [];
    let size = 0;
    for (const unit of units) {
        current.push(unit);
        size += unit.text.length;
        if (size < CHUNK_CHARS) continue;
        const last = current[current.length - 1];
        if (isHeading(last) && current.length > 1) {
            current.pop();
            groups.push(current);
            current = [last];
            size = last.text.length;
        } else {
            groups.push(current);
            current = [];
            size = 0;
        }
    }
    if (current.length > 0) groups.push(current);
    return groups;
}

/** What kind of paragraph a unit is (told to the model in the delimiter), derived from the AsciiDoc prefix. */
function unitKind(unit: Unit): string | undefined {
    const {prefix} = unit;
    if (isHeading(unit)) return "heading";
    if (prefix === ".") return "block title";
    const attribute = prefix.match(/^:([^:\s]+):/);
    if (attribute) return `attribute ${attribute[1]}`;
    if (prefix.endsWith("|")) return "table cell";
    if (/^(?:TIP|NOTE|CAUTION|WARNING|IMPORTANT):/.test(prefix)) return "admonition";
    if (/\S/.test(prefix)) return "list item";
    return undefined;
}

/** The static part of the prompt: rules, background and glossary. Identical for all chunks of a file. */
function buildSystemPrompt(context: TranslationContext): string {
    const parts = [
        "You are a professional translator for a sports-science training book about epee fencing.",
        `Translate from German into ${context.languageName}. Output ONLY the translation, without any explanation.`,
        "",
        "Rules:",
        "- The text is AsciiDoc. Keep the markup characters (*bold*, _italic_, `monospace`) around the same words.",
        "- The input consists of numbered paragraphs. Each paragraph starts with a delimiter line of the form ⟦P<n>⟧ or ⟦P<n>|<kind>⟧ (the kind, e.g. heading, list item or table cell, only tells you what the paragraph is). " +
        "Output every paragraph in the same order, each starting with its delimiter line exactly as given. Never merge, split, skip or add paragraphs.",
        "- Keep every marker of the form §<number>§ exactly as it is, exactly once each, at the matching place in the sentence. Do not translate, remove, merge or renumber the markers.",
        "- A heading stays a short heading without a final period.",
        "- Use the glossary translations whenever the term occurs; inflect them naturally where the target language requires it.",
        "- Already translated text is given as context only. Keep terminology and style consistent with it. Do not output it.",
        "",
        "[Background]",
        context.background,
    ];
    if (context.glossary.length > 0) {
        parts.push("", "[Glossary]");
        for (const entry of context.glossary) parts.push(`${entry.label} → ${entry.target}`);
    }
    return parts.join("\n");
}

/** The changing part of the prompt: context of the chunk and the numbered paragraphs. */
function buildUserPrompt(batch: Unit[], context: TranslationContext): string {
    const parts: string[] = [];
    if (context.section) parts.push(`[Current section, already translated] ${context.section}`, "");
    if (context.previous) parts.push("[Preceding text, already translated - context only, do not output it]", context.previous, "");
    parts.push(`Translate the following paragraphs into ${context.languageName}:`, "");
    batch.forEach((unit, index) => {
        const kind = unitKind(unit);
        parts.push(`⟦P${index + 1}${kind ? `|${kind}` : ""}⟧`, unit.text, "");
    });
    return parts.join("\n").trimEnd();
}

/** Splits the answer at the delimiters. Returns undefined unless the delimiters 1..count are complete and in order. */
export function splitAnswer(answer: string, count: number): string[] | undefined {
    const delimiters = [...answer.matchAll(/⟦P\s*(\d+)[^⟧]*⟧/g)];
    if (delimiters.length !== count) return undefined;
    if (answer.slice(0, delimiters[0]?.index ?? 0).trim() !== "") return undefined;
    const texts: string[] = [];
    for (const [index, delimiter] of delimiters.entries()) {
        if (Number(delimiter[1]) !== index + 1) return undefined;
        const start = delimiter.index + delimiter[0].length;
        const end = delimiters[index + 1]?.index ?? answer.length;
        texts.push(answer.slice(start, end));
    }
    return texts;
}

// ---------------------------------------------------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------------------------------------------------

export class DeepseekTranslateServer implements TranslationServer {
    readonly retries: number;
    readonly reasoning: ReasoningEffort;

    private readonly glossaries = new Map<string, GlossaryEntry[]>();
    private readonly usage = emptyUsage();
    private apiKey: string | undefined;
    private filesTranslated = 0;
    private interrupted = false;

    constructor(options: DeepseekServerOptions = {}) {
        this.retries = options.retries ?? TEMPERATURES.length;
        this.reasoning = options.reasoning ?? DEFAULT_REASONING;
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

    interrupt(): void {
        this.interrupted = true;
    }

    /** Prints the token and cost summary of all requests of this run (only if more than one file was translated; a single file already printed it). */
    async dispose(): Promise<void> {
        if (this.usage.requests === 0 || this.filesTranslated < 2) return;
        console.log(`Usage:    ${this.usage.requests} requests in total, ${formatUsage(this.usage)}`);
    }

    dryRun(source: string): boolean {
        const ok = dryRunSource(source);
        const units = segment(readTextFile(source)).filter((c): c is Unit => c.type === "unit" && needsTranslation(c));
        const groups = groupUnits(units);
        console.log(`Chunks:   ${groups.length} (about ${CHUNK_CHARS} characters each): ${groups.map((g) => g.length).join(", ")} paragraphs`);
        return ok;
    }

    async translateFile(source: string, dest: string, options: TranslateFileOptions): Promise<TranslateResult> {
        const limit = options.limit ?? Infinity;
        const {target} = options;
        const text = readTextFile(source);
        const chunks = segment(text);
        const allUnits = chunks.filter((c): c is Unit => c.type === "unit" && needsTranslation(c));
        const units = allUnits.slice(0, limit);
        const groups = groupUnits(units);

        console.log(`Input:    ${source}`);
        console.log(`Output:   ${dest} (${target.languageName})`);
        console.log(`Model:    ${DEEPSEEK_MODEL_ID} via OpenRouter, reasoning ${this.reasoning}, max_tokens ${MAX_TOKENS}`);
        console.log(`Units:    ${allUnits.length} to translate${Number.isFinite(limit) ? ` (limited to ${units.length})` : ""}, ${groups.length} chunks of about ${CHUNK_CHARS} characters`);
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
        const systemPrompt = buildSystemPrompt(context);

        const apiKey = (this.apiKey ??= loadApiKey());
        this.filesTranslated++;
        const translations = new Map<Unit, string>();
        let failed = 0;
        const started = Date.now();
        const fileUsage = emptyUsage();

        const renderAll = () =>
            chunks
                .map((chunk) => {
                    if (chunk.type === "raw") return chunk.text;
                    const translated = translations.get(chunk);
                    return translated === undefined ? renderOriginal(chunk) : renderUnit(chunk, translated);
                })
                .join("\n");
        let lastSave = 0;
        const save = (force: boolean) => {
            if (!force && Date.now() - lastSave < SAVE_INTERVAL_MS) return;
            writeFileAtomic(dest, renderAll());
            lastSave = Date.now();
        };

        try {
            let done = 0;
            for (const [index, group] of groups.entries()) {
                if (this.interrupted) break;
                const characters = group.reduce((sum, unit) => sum + unit.text.length, 0);
                console.log(`[chunk ${index + 1}/${groups.length}] line ${group[0].line}: ${group.length} paragraphs, ${characters} characters: ${preview(group[0].text)}`);
                const chunkStarted = Date.now();

                const accepted = await this.translateGroup(apiKey, group, context, systemPrompt, fileUsage);
                for (const [unit, translation] of accepted) translations.set(unit, translation);
                const rejected = group.filter((unit) => !accepted.has(unit));
                failed += rejected.length;
                for (const unit of rejected) console.warn(`          WARN: no usable translation after ${this.retries} attempts for line ${unit.line}, kept the German text.`);

                const translated = group.filter((unit) => accepted.has(unit));
                if (translated.length > 0) {
                    context.previous = contextText(translated.map((unit) => accepted.get(unit)).join(" "));
                    const headings = translated.filter((unit) => isHeading(unit));
                    if (headings.length > 0) context.section = contextText(accepted.get(headings[headings.length - 1]) ?? "");
                }

                done += group.length;
                const seconds = (Date.now() - chunkStarted) / 1000;
                const averageSeconds = (Date.now() - started) / 1000 / (index + 1);
                console.log(`          ${rejected.length === 0 ? "done" : `${rejected.length} of ${group.length} failed`} in ${seconds.toFixed(1)}s, ${done}/${units.length} paragraphs, about ${formatDuration(averageSeconds * (groups.length - index - 1))} left`);
                save(true);
            }
        } finally {
            if (this.interrupted) console.log("Saving the translated part before stopping ...");
            save(true);
        }

        const seconds = Math.round((Date.now() - started) / 1000);
        const remaining = allUnits.length - translations.size - failed;
        console.log(
            `${this.interrupted ? "Stopped" : "Done"} after ${formatDuration(seconds)}: ${translations.size} translated, ${failed} kept in German` +
            `${remaining > 0 ? `, ${remaining} not yet translated` : ""}. Written to ${dest}`,
        );
        if (fileUsage.requests > 0) console.log(`Usage:    ${fileUsage.requests} requests, ${formatUsage(fileUsage)}`);
        return {translated: translations.size, failed, remaining, interrupted: this.interrupted};
    }

    /**
     * Translates one chunk. The first attempt sends the whole chunk; paragraphs that are not accepted are requested
     * one by one in the following attempts (lower temperature each time).
     */
    private async translateGroup(apiKey: string, group: Unit[], context: TranslationContext, systemPrompt: string, fileUsage: Usage): Promise<Map<Unit, string>> {
        const accepted = new Map<Unit, string>();
        let pending = group;
        for (let attempt = 0; attempt < this.retries && pending.length > 0; attempt++) {
            const temperature = TEMPERATURES[Math.min(attempt, TEMPERATURES.length - 1)];
            if (attempt > 0) console.log(`          attempt ${attempt + 1}/${this.retries}: ${pending.length} paragraphs again, one by one (temperature ${temperature})`);
            const batches = attempt === 0 ? [pending] : pending.map((unit) => [unit]);
            for (const batch of batches) {
                const result = await this.translateBatch(apiKey, batch, context, systemPrompt, temperature, fileUsage);
                for (const [unit, translation] of result) accepted.set(unit, translation);
            }
            pending = pending.filter((unit) => !accepted.has(unit));
        }
        return accepted;
    }

    /** One request. Returns the paragraphs of the answer that are usable. */
    private async translateBatch(apiKey: string, batch: Unit[], context: TranslationContext, systemPrompt: string, temperature: number, fileUsage: Usage): Promise<Map<Unit, string>> {
        const accepted = new Map<Unit, string>();
        const messages: ChatMessage[] = [
            {role: "system", content: systemPrompt},
            {role: "user", content: buildUserPrompt(batch, context)},
        ];
        const result = await chat(apiKey, messages, temperature, this.reasoning);
        for (const total of [this.usage, fileUsage]) {
            total.requests++;
            total.promptTokens += result.usage.promptTokens;
            total.cachedTokens += result.usage.cachedTokens;
            total.completionTokens += result.usage.completionTokens;
            total.reasoningTokens += result.usage.reasoningTokens;
            total.cost += result.usage.cost;
        }
        console.log(`          ${batch.length} paragraphs: ${formatUsage(result.usage)}`);

        if (result.finishReason !== "stop") {
            console.log(`          answer rejected: finish_reason "${result.finishReason}" (cut off or incomplete)`);
            return accepted;
        }
        const texts = splitAnswer(result.content, batch.length);
        if (!texts) {
            console.log("          answer rejected: delimiters missing, duplicated or out of order");
            return accepted;
        }
        batch.forEach((unit, index) => {
            const answer = cleanAnswer(texts[index]);
            const plausibleLength = answer.length > 0 && answer.length < unit.text.length * 4 + 40;
            if (plausibleLength && markersMatch(unit, answer)) {
                accepted.set(unit, enforceGlossary(answer, context.glossary));
            } else {
                console.log(`          paragraph at line ${unit.line} rejected: ${plausibleLength ? "markers lost, duplicated or changed" : "answer empty or implausibly long"}`);
            }
        });
        return accepted;
    }
}
