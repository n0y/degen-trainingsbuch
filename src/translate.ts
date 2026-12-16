/**
 * CLI: translates one AsciiDoc file from German to another language, with a local Hy-MT3 model or with DeepSeek V4.1
 * Flash via OpenRouter. The actual work is done by the translation servers (translate-hymt3.server.ts,
 * translate-deepseek.server.ts), selected with --model (translate-backend.ts).
 *
 * Usage:
 *   npm run translate -- <input.adoc> <output.adoc> [--lang en|ua] [--model HY-MT3|HY-MT3-FAST|HY-MT3-MEDIUM|HY-MT3-LARGE|HY-MT3-FULL|DEEPSEEK]
 *                         [--reasoning none|low|high|max] [--glossary <file>] [--retries <n>] [--limit <n>] [--dry-run]
 *
 * --lang selects the target language (default en). --model HY-MT3 (default) is the local Hy-MT3 model in the default size
 * (FAST; the sizes can be selected with HY-MT3-FAST|MEDIUM|LARGE|FULL); DEEPSEEK uses the OpenRouter API (OPENROUTER_API_KEY in the environment or in .env).
 * --reasoning is the reasoning effort of DEEPSEEK (default low). --glossary overrides the glossary file of the language.
 * An aborted run (Ctrl+C) keeps the paragraphs translated so far in the output file; running the command again starts from the beginning.
 */
import {selectTranslations, type TranslationComponent} from "./book-layout";
import {createTranslateServer, DEFAULT_MODEL_CHOICE, describeModel, MODEL_OPTIONS, type ModelChoice, parseModelChoice, REASONING_OPTIONS} from "./translate-backend";
import {TEMPERATURES} from "./translate-common";
import {parseReasoningEffort, type ReasoningEffort} from "./translate-deepseek.server";

interface Options {
    input: string;
    output: string;
    target: TranslationComponent;
    model: ModelChoice;
    reasoning: ReasoningEffort | undefined;
    glossary: string | undefined;
    retries: number;
    limit: number;
    dryRun: boolean;
}

const USAGE = `Usage: npm run translate -- <input.adoc> <output.adoc> [--lang en|ua] [--model ${MODEL_OPTIONS}] [--reasoning ${REASONING_OPTIONS}] [--glossary <file>] [--retries <n>] [--limit <n>] [--dry-run]`;

function parseArgs(argv: string[]): Options {
    const positional: string[] = [];
    let lang = "en";
    const opts = {model: DEFAULT_MODEL_CHOICE, reasoning: undefined as ReasoningEffort | undefined, glossary: undefined as string | undefined, retries: TEMPERATURES.length, limit: Infinity, dryRun: false};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--") continue; // pnpm hands the separator of "pnpm run script -- args" to the script
        const next = () => {
            const value = argv[++i];
            if (value === undefined) throw new Error(`Missing value for ${arg}`);
            return value;
        };
        if (arg === "--lang") lang = next();
        else if (arg === "--model") opts.model = parseModelChoice(next());
        else if (arg === "--reasoning") opts.reasoning = parseReasoningEffort(next());
        else if (arg === "--glossary") opts.glossary = next();
        else if (arg === "--retries") opts.retries = Math.max(1, Number(next()));
        else if (arg === "--limit") opts.limit = Number(next());
        else if (arg === "--dry-run") opts.dryRun = true;
        else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}`);
        else positional.push(arg);
    }
    if (positional.length !== 2) throw new Error(USAGE);
    if (lang === "all") throw new Error(`--lang all is only possible for translate-components.ts\n${USAGE}`);
    return {input: positional[0], output: positional[1], target: selectTranslations(lang)[0], ...opts};
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const server = createTranslateServer({model: options.model, retries: options.retries, reasoning: options.reasoning});

    if (options.dryRun) {
        if (!server.dryRun(options.input)) process.exitCode = 1;
        return;
    }

    process.on("SIGINT", () => {
        if (process.exitCode === 130) process.exit(130);
        process.exitCode = 130;
        console.log("\nInterrupted: finishing the current paragraph, then saving. Press Ctrl+C again to quit immediately.");
        server.interrupt();
    });

    try {
        console.log(`Task:     translate ${options.input} -> ${options.output} (${options.target.languageName}) with model ${describeModel(options.model)}`);
        const result = await server.translateFile(options.input, options.output, {target: options.target, glossary: options.glossary, limit: options.limit});
        if (result.interrupted) console.log("Run the same command again to start from the beginning (there is no cache).");
    } finally {
        await server.dispose();
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
