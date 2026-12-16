/**
 * Selection of the translation backend for the command line tools (--model):
 *
 *   HY-MT3            local Hy-MT3 model with the default size (FAST), translate-hymt3.server.ts
 *   HY-MT3-FAST|HY-MT3-MEDIUM|HY-MT3-LARGE|HY-MT3-FULL  local Hy-MT3 model of the given size
 *   DEEPSEEK          DeepSeek V4.1 Flash via OpenRouter, translate-deepseek.server.ts (needs OPENROUTER_API_KEY)
 */
import type {TranslationServer} from "./translate-common";
import {DEFAULT_REASONING, DeepseekTranslateServer, type ReasoningEffort} from "./translate-deepseek.server";
import {DEFAULT_MODEL, HyMt3TranslateServer, parseTranslationModel, TranslationModel} from "./translate-hymt3.server";

export const MODEL_OPTIONS = "HY-MT3|HY-MT3-FAST|HY-MT3-MEDIUM|HY-MT3-LARGE|HY-MT3-FULL|DEEPSEEK";
export const REASONING_OPTIONS = "none|low|high|max";

export type ModelChoice = {kind: "hymt3"; model: TranslationModel} | {kind: "deepseek"};

/** The default is the local Hy-MT3 model. */
export const DEFAULT_MODEL_CHOICE: ModelChoice = {kind: "hymt3", model: DEFAULT_MODEL};

const HYMT3_PREFIX = "HY-MT3-";

/** Resolves the value of --model (case-insensitive). HY-MT3 alone is the default size of the local model. */
export function parseModelChoice(name: string): ModelChoice {
    const key = name.toUpperCase();
    if (key === "DEEPSEEK") return {kind: "deepseek"};
    if (key === "HY-MT3") return DEFAULT_MODEL_CHOICE;
    if (key.startsWith(HYMT3_PREFIX)) {
        try {
            return {kind: "hymt3", model: parseTranslationModel(key.slice(HYMT3_PREFIX.length))};
        } catch {
            // falls through to the error below
        }
    }
    throw new Error(`Unknown model "${name}". Choose one of: ${MODEL_OPTIONS.split("|").join(", ")}`);
}

export interface TranslateServerSettings {
    model: ModelChoice;
    /** Number of attempts per paragraph. */
    retries: number;
    /** Reasoning effort, only used by DEEPSEEK (default "low"). */
    reasoning?: ReasoningEffort;
}

export function createTranslateServer(settings: TranslateServerSettings): TranslationServer {
    if (settings.model.kind === "deepseek") {
        return new DeepseekTranslateServer({retries: settings.retries, reasoning: settings.reasoning ?? DEFAULT_REASONING});
    }
    if (settings.reasoning !== undefined) console.warn("WARN: --reasoning is only used with --model DEEPSEEK and is ignored.");
    return new HyMt3TranslateServer({model: settings.model.model, retries: settings.retries});
}

/** Short description of the model for log output. */
export function describeModel(choice: ModelChoice): string {
    return choice.kind === "deepseek" ? "DEEPSEEK" : `HY-MT3 (${choice.model})`;
}
