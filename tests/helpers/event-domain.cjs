const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { compileFunction } = require("node:vm");
const ts = require("typescript");

function load(name, dependencies = {}) {
  const source = readFileSync(resolve(__dirname, "../../src/lib/events", name + ".ts"), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  compileFunction(outputText, ["exports", "require"])(exports, id => {
    if (!(id in dependencies)) throw Error("Missing test dependency " + id);
    return dependencies[id];
  });
  return exports;
}

const config = load("config");
const converter = load("converter", { "@/lib/events/config": config });
const validation = load("validation", { "./youtube": load("youtube"), "./instagram": load("instagram") });
function eventService(db) {
  return load("event-service", {
    "firebase/firestore": require("firebase/firestore"),
    "@/lib/firebase": { db },
    "@/lib/events/converter": converter,
    "@/lib/events/gallery-service": {},
    "@/lib/events/validation": validation,
  }).EventService;
}

module.exports = { ...config, ...converter, ...validation, ...load("ordering"), ...load("lifecycle"), eventService };
