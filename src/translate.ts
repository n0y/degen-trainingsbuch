/**
 * CLI: translates an AsciiDoc file from German to US English with a local Hy-MT model.
 * The actual work is done by TranslateServer (translate.server.ts).
 *
 * Usage:
 *   npm run translate -- <input.adoc> <output.adoc> [--model FAST|MEDIUM|LARGE|FULL] [--glossary <file>]
 *                         [--retries <n>] [--limit <n>] [--dry-run]
 *
 * An aborted run (Ctrl+C) keeps the paragraphs translated so far in the output file; running the command again starts from the beginning.
 */
import {DEFAULT_GLOSSARY, DEFAULT_MODEL, parseTranslationModel, TEMPERATURES, TranslateServer, TranslationModel} from "./translate.server";

interface Options {
    input: string;
    output: string;
    model: TranslationModel;
    glossary: string;
    retries: number;
    limit: number;
    dryRun: boolean;
}

function parseArgs(argv: string[]): Options {
    const positional: string[] = [];
    const opts = {model: DEFAULT_MODEL, glossary: DEFAULT_GLOSSARY, retries: TEMPERATURES.length, limit: Infinity, dryRun: false};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--") continue; // pnpm hands the separator of "pnpm run script -- args" to the script
        const next = () => {
            const value = argv[++i];
            if (value === undefined) throw new Error(`Missing value for ${arg}`);
            return value;
        };
        if (arg === "--model") opts.model = parseTranslationModel(next());
        else if (arg === "--glossary") opts.glossary = next();
        else if (arg === "--retries") opts.retries = Math.max(1, Number(next()));
        else if (arg === "--limit") opts.limit = Number(next());
        else if (arg === "--dry-run") opts.dryRun = true;
        else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}`);
        else positional.push(arg);
    }
    if (positional.length !== 2) {
        throw new Error("Usage: npm run translate -- <input.adoc> <output.adoc> [--model FAST|MEDIUM|LARGE|FULL] [--glossary <file>] [--retries <n>] [--limit <n>] [--dry-run]");
    }
    return {input: positional[0], output: positional[1], ...opts};
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const server = new TranslateServer({model: options.model, glossary: options.glossary, retries: options.retries});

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
        console.log(`Task:     translate ${options.input} -> ${options.output} with model ${options.model}`);
        const result = await server.translateFile(options.input, options.output, {limit: options.limit});
        if (result.interrupted) console.log("Run the same command again to start from the beginning (there is no cache).");
    } finally {
        await server.dispose();
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
