// Renders src-tauri/icons/icon-source.svg to a 1024 px PNG for `npx tauri icon`.
//   npm run icon
import { readFileSync, writeFileSync } from "node:fs";
import { Resvg } from "@resvg/resvg-js";

const svg = readFileSync("src-tauri/icons/icon-source.svg", "utf8");
const png = new Resvg(svg, { fitTo: { mode: "width", value: 1024 } }).render().asPng();
writeFileSync("src-tauri/icons/icon-source.png", png);
console.log(`wrote src-tauri/icons/icon-source.png (${png.length} bytes)`);
