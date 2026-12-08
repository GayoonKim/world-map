import { readFile, writeFile } from "node:fs/promises";

const components = ["core", "markup", "clike", "javascript", "typescript", "jsx", "tsx", "swift"];
const readPrism = file => readFile(new URL(import.meta.resolve(`prismjs/${file}`)), "utf8");
const [license, ...scripts] = await Promise.all([
  readPrism("LICENSE"),
  ...components.map(name => readPrism(`components/prism-${name}.min.js`)),
]);
await writeFile(new URL("../dist/source-prism.js", import.meta.url), [`/*!\n${license.trimEnd()}\n*/`, ...scripts].join("\n"));
