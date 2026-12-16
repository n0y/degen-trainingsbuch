/**
 * Layout of the book: one Antora component per language, each with its own module ROOT.
 * The German component is the source. All other components (TRANSLATIONS) are created from it by translate-components.ts.
 */
import path from "node:path";

export interface BookComponent {
    /** Component name (name in antora.yml, first segment of the URL). */
    name: string;
    /** Directory of the component (contains antora.yml and modules/). */
    directory: string;
    /** Keywords that mark a partial as an exercise (the keywords are translated together with the partials). */
    exerciseKeywords: string[];
    /**
     * Short language code. It is used on the command line (--lang) and as suffix of the per-language AsciiDoc attributes
     * `:translate-glossary-<code>:` and `:translate-background-<code>:`.
     * Note: this is our own code ("ua"), not the code of the model (Hy-MT3 calls Ukrainian "uk").
     */
    code: string;
}

/** A component that is created from the German one. */
export interface TranslationComponent extends BookComponent {
    /** Name of the target language in the prompt of the translation model. */
    languageName: string;
    /** Glossary file (`* German -> target` lines) for this language. */
    glossary: string;
}

export const GERMAN: BookComponent = {
    name: "fintenfisch-de",
    directory: "repository/fintenfisch-de",
    exerciseKeywords: ["uebung"],
    code: "de",
};

export const ENGLISH: TranslationComponent = {
    name: "parrykeet-org",
    directory: "repository/parrykeet-org",
    exerciseKeywords: ["exercise", "uebung"],
    code: "en",
    languageName: "American English",
    glossary: "src/glossary/de-en.adoc",
};

export const UKRAINIAN: TranslationComponent = {
    name: "pariruha-ua",
    directory: "repository/pariruha-ua",
    exerciseKeywords: ["exercise", "uebung"],
    code: "ua",
    languageName: "Ukrainian",
    glossary: "src/glossary/de-ua.adoc",
};

/** All components that are created from the German source by translation. */
export const TRANSLATIONS: TranslationComponent[] = [ENGLISH, UKRAINIAN];

export const COMPONENTS: BookComponent[] = [GERMAN, ...TRANSLATIONS];

/** The translations selected by `--lang <code>|all` (default: all). */
export function selectTranslations(code: string): TranslationComponent[] {
    if (code === "all") return TRANSLATIONS;
    const found = TRANSLATIONS.find((translation) => translation.code === code);
    if (!found) throw new Error(`Unknown language "${code}". Choose one of: ${TRANSLATIONS.map((t) => t.code).join(", ")}, all`);
    return [found];
}

/** The module ROOT of a component: repository/<component>/modules/ROOT */
export function rootModule(component: BookComponent): string {
    return path.join(component.directory, "modules", "ROOT");
}

/** The directories for generated partials (bibliography, licenses, ...) of all components. */
export function generatedPartialsDirectories(): string[] {
    return COMPONENTS.map((component) => path.join(rootModule(component), "partials", "gen"));
}
