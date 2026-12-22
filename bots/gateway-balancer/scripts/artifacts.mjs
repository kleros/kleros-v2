// Checks on the Hardhat artifacts export-contracts.mjs exports: each deploys as is and was built from the sources on
// disk. No side effects, so src/contracts/artifacts.test.ts can run them on a synthetic tree.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { installedPackageDir } from "./contractSources.mjs";

/** `__$<34 hex>$__`: the placeholder solc leaves in bytecode for each library address still to link. */
const LIBRARY_PLACEHOLDER = /__\$[0-9a-f]{34}\$__/i;

/** An artifact under artifactsDir that deploys as is: no library to link and creation bytecode present. */
export function readDeployableArtifact(artifactsDir, artifactPath) {
  const artifact = JSON.parse(readFileSync(path.join(artifactsDir, artifactPath), "utf8"));
  // Before the hex test: an unlinked placeholder is not hex either, and would read as "no creation bytecode".
  if (Object.keys(artifact.linkReferences ?? {}).length > 0 || LIBRARY_PLACEHOLDER.test(artifact.bytecode ?? "")) {
    throw new Error(`${artifactPath} needs linked libraries, which the Anvil tests do not deploy`);
  }
  if (typeof artifact.bytecode !== "string" || !/^0x(?:[0-9a-f]{2})+$/i.test(artifact.bytecode)) {
    throw new Error(`${artifactPath} has no creation bytecode (abstract contract or interface?)`);
  }
  return artifact;
}

/** The Hardhat build-info file an artifact was compiled in, from the artifact's `.dbg.json`. */
export function buildInfoPathOf(artifactsDir, artifactPath) {
  const debugPath = path.join(artifactsDir, artifactPath.replace(/\.json$/, ".dbg.json"));
  return path.resolve(path.dirname(debugPath), JSON.parse(readFileSync(debugPath, "utf8")).buildInfo);
}

/** The compiler and settings of a build-info, for provenance. */
export function describeCompiler(buildInfo) {
  const { optimizer = {}, viaIR = false, evmVersion = "default" } = buildInfo.input.settings;
  const runs = optimizer.enabled ? `optimizer ${optimizer.runs} runs` : "optimizer off";
  return `solc ${buildInfo.solcVersion}, viaIR ${viaIR}, ${runs}, evm ${evmVersion}`;
}

/**
 * The file the contracts build reads for a source name, as Hardhat's isLocalSourceName decides: local when its first
 * path segment is in contractsDir, otherwise a package file in the copy installedPackageDir resolves.
 */
function sourceFile(contractsDir, sourceName) {
  const segments = sourceName.split("/");
  const local =
    !sourceName.includes("node_modules") &&
    !sourceName.startsWith("hardhat/console.sol") &&
    existsSync(path.join(contractsDir, segments[0]));
  if (local) return path.join(contractsDir, sourceName);
  const packageLength = sourceName.startsWith("@") ? 2 : 1;
  const packageName = segments.slice(0, packageLength).join("/");
  return path.join(installedPackageDir(contractsDir, packageName), ...segments.slice(packageLength));
}

/**
 * Why the artifact is stale, one line per reason; empty when it is fresh. It is fresh when its build-info's output for
 * it has its bytecode and every source in its solc metadata (the files it was compiled from, packages included) still
 * has the compiled text on disk. Only those sources count: after an incremental compile, a build-info still holds the
 * old text of files this contract never imports.
 */
export function staleSources(contractsDir, artifact, buildInfo) {
  const { sourceName, contractName } = artifact;
  const compiled = buildInfo.output?.contracts?.[sourceName]?.[contractName];
  if (!compiled?.metadata)
    return [`${sourceName}:${contractName}: not in its build-info, or compiled without metadata`];
  const stale = [];
  if (`0x${compiled.evm?.bytecode?.object}` !== artifact.bytecode) {
    stale.push(`${sourceName}:${contractName}: the artifact's bytecode is not its build-info's`);
  }
  for (const source of Object.keys(JSON.parse(compiled.metadata).sources).sort()) {
    const compiledText = buildInfo.input.sources[source]?.content;
    let file;
    try {
      file = sourceFile(contractsDir, source);
    } catch (error) {
      stale.push(`${source}: ${error.message}`);
      continue;
    }
    if (compiledText === undefined) stale.push(`${source}: not in the build-info's input`);
    else if (!existsSync(file)) stale.push(`${source}: no longer on disk`);
    else if (readFileSync(file, "utf8") !== compiledText) stale.push(`${source}: changed since the build`);
  }
  return stale;
}
