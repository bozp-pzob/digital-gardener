// The original plugin loader and ts-node scripts require CommonJS.
const fs = require("node:fs");
for (const pattern of require("../tsconfig.garden.json").include) {
  const directory = pattern.split("/")[1];
  fs.writeFileSync(`dist/${directory}/package.json`, '{"type":"module"}\n');
}
fs.chmodSync("dist/cli/main.js", 0o755);
