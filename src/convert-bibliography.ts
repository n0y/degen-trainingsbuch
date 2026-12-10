import path from "node:path";
import Cite from "citation-js";
import {readTextFile, writeTextFile} from "./text-files";

const parse = Cite.parse.input.chain;

const targetDirectories = [
    path.join(process.cwd(), "repository", "modules", "ROOT", "partials", "gen"),
    path.join(process.cwd(), "repository", "modules", "parrykeet", "partials", "gen"),
];

console.log(`Reading bibliography: repository/modules/ROOT/literatur.bib`);
const fileContent = readTextFile(path.join(process.cwd(), "repository/modules/ROOT/literatur.bib"));
const cite = new Cite().set(parse(fileContent));
console.log(`Found ${cite.data.length} citations, generating AsciiDoc anchors and APA entries ...`);

let cites = ":translate-hint: never\n";

for (const singleCitation of cite) {
    const singleCite = new Cite(singleCitation);

    cites = cites +
`
[[cite-${singleCitation.id}]]
//tag::${singleCitation.id}[]
ifndef::render-content[]
xref:bibliography.adoc#cite-${singleCitation.id}[${singleCite.format("citation")}]
endif::[]
//end::${singleCitation.id}[]
ifdef::render-content[]
${singleCite.get({format: "string", type: "string", style: "citation-apa", lang: "de-DE"})}endif::[]
`;
}

for (const dir of targetDirectories) {
    writeTextFile(path.join(dir, "bibliography.adoc"), cites);
    console.log(`Written: ${path.join(dir, "bibliography.adoc")}`);
}

console.log("OK");
