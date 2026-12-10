/**
 * Layout of the book: one Antora component per language, each with its own module ROOT.
 * The English component is created from the German one by translate-book.ts.
 */
import path from "node:path";

export interface BookComponent {
    /** Component name (name in antora.yml, first segment of the URL). */
    name: string;
    /** Directory of the component (contains antora.yml and modules/). */
    directory: string;
    /** Keywords that mark a partial as an exercise (the keywords are translated together with the partials). */
    exerciseKeywords: string[];
}

export const GERMAN: BookComponent = {
    name: "fintenfisch-de",
    directory: "repository/fintenfisch-de",
    exerciseKeywords: ["uebung"],
};

export const ENGLISH: BookComponent = {
    name: "parrykeet-org",
    directory: "repository/parrykeet-org",
    exerciseKeywords: ["exercise", "uebung"],
};

export const COMPONENTS: BookComponent[] = [GERMAN, ENGLISH];

/** The module ROOT of a component: repository/<component>/modules/ROOT */
export function rootModule(component: BookComponent): string {
    return path.join(component.directory, "modules", "ROOT");
}

/** The directories for generated partials (bibliography, licenses, ...) of all components. */
export function generatedPartialsDirectories(): string[] {
    return COMPONENTS.map((component) => path.join(rootModule(component), "partials", "gen"));
}
