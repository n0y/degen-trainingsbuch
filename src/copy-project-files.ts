import path from "node:path";
import {generatedPartialsDirectories} from "./book-layout";
import {copyTextFile} from "./text-files";

console.log("Copying AUTOREN.adoc, LICENSE.en.adoc and the UI bundle license into the generated partials ...");
for (const genDir of generatedPartialsDirectories()) {
    console.log(`  -> ${genDir}`);
    copyTextFile("AUTOREN.adoc", path.join(genDir, "AUTOREN.adoc"));
    copyTextFile("LICENSE.en.adoc", path.join(genDir, "license-cc-sa-4.en.adoc"));
    copyTextFile("LICENSE.adoc", path.join(genDir, "license-cc-sa-4.de.adoc"));
    copyTextFile("src/ui-bundle/LICENSE", path.join(genDir, "license-mpl-2.txt"));
}
console.log("OK");
