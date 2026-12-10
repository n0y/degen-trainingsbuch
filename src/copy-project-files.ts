import path from "node:path";
import {copyTextFile} from "./text-files";

console.log("Copying AUTOREN.adoc, LICENSE.adoc and the UI bundle license into the generated partials ...");
for (const genDir of [
    "repository/modules/ROOT/partials/gen",
    "repository/modules/parrykeet/partials/gen",
]) {
    console.log(`  -> ${genDir}`);
    copyTextFile("AUTOREN.adoc", path.join(genDir, "AUTOREN.adoc"));
    copyTextFile("LICENSE.adoc", path.join(genDir, "license-cc-sa-4.adoc"));
    copyTextFile("src/ui-bundle/LICENSE", path.join(genDir, "license-mpl-2.txt"));
}
console.log("OK");
