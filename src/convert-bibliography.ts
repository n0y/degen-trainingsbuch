import path from "node:path";
import Cite from "citation-js";
import {GERMAN, generatedPartialsDirectories, rootModule} from "./book-layout";
import {readTextFile, writeTextFile} from "./text-files";

const parse = Cite.parse.input.chain;

const targetDirectories = generatedPartialsDirectories();
const bibliography = path.join(rootModule(GERMAN), "literatur.bib");

console.log(`Reading bibliography: ${bibliography}`);
const fileContent = readTextFile(bibliography);
const cite = new Cite().set(parse(fileContent));
console.log(`Found ${cite.data.length} citations, generating AsciiDoc anchors and APA entries ...`);

let cites = ":translate-hint: never\n";

cites = cites + [...cite]
    .map(singleCitation => {
        const singleCite = new Cite(singleCitation);
        return '' +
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
    })
    .sort()
    .join('\n');

for (const dir of targetDirectories) {
    writeTextFile(path.join(dir, "bibliography.adoc"), cites);
    console.log(`Written: ${path.join(dir, "bibliography.adoc")}`);
}

console.log("OK");
