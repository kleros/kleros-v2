import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildInfoPathOf,
  describeCompiler,
  readDeployableArtifact,
  staleSources,
  type HardhatArtifact,
  type HardhatBuildInfo,
} from "../../scripts/artifacts.mjs";

// A synthetic Hardhat tree: repo/contracts holds the project, repo/node_modules the package it imports, the way the
// monorepo hoists @kleros/veashi-sdk and @openzeppelin/contracts. contracts/artifacts is not tracked, so these
// checks cannot be tested on the real build.
const GATEWAY = "contract Gateway is Lib {}\n";
const LIB = "contract Lib {}\n";
const UNRELATED_COMPILED = "contract Unrelated {}\n";
const LIB_SOURCE = "@acme/lib/contracts/Lib.sol";
const ARTIFACT_PATH = "src/Gateway.sol/Gateway.json";

let repo: string;
let contractsDir: string;
let artifactsDir: string;

const write = (file: string, content: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
};
const writeJson = (file: string, value: unknown) => write(file, JSON.stringify(value));

function artifact(overrides: Partial<HardhatArtifact> = {}): HardhatArtifact {
  return {
    contractName: "Gateway",
    sourceName: "src/Gateway.sol",
    abi: [{ type: "function", name: "f", inputs: [], outputs: [], stateMutability: "view" }],
    bytecode: "0x6080",
    linkReferences: {},
    ...overrides,
  };
}

function buildInfo(): HardhatBuildInfo {
  return {
    solcVersion: "0.8.30",
    input: {
      settings: { optimizer: { enabled: true, runs: 10000 }, viaIR: true, evmVersion: "paris" },
      sources: {
        "src/Gateway.sol": { content: GATEWAY },
        [LIB_SOURCE]: { content: LIB },
        // In the build-info but not imported by Gateway: after an incremental compile it may hold old text.
        "src/Unrelated.sol": { content: UNRELATED_COMPILED },
      },
    },
    output: {
      contracts: {
        "src/Gateway.sol": {
          Gateway: {
            metadata: JSON.stringify({ sources: { "src/Gateway.sol": {}, [LIB_SOURCE]: {} } }),
            evm: { bytecode: { object: "6080" } },
          },
        },
      },
    },
  };
}

beforeEach(() => {
  repo = mkdtempSync(path.join(tmpdir(), "gbb-artifacts-"));
  contractsDir = path.join(repo, "contracts");
  artifactsDir = path.join(contractsDir, "artifacts");
  write(path.join(contractsDir, "src/Gateway.sol"), GATEWAY);
  write(path.join(contractsDir, "src/Unrelated.sol"), "contract Unrelated { uint256 edited; }\n");
  writeJson(path.join(repo, "node_modules/@acme/lib/package.json"), { name: "@acme/lib", version: "1.0.0" });
  write(path.join(repo, "node_modules", LIB_SOURCE), LIB);
  writeJson(path.join(artifactsDir, ARTIFACT_PATH), artifact());
  writeJson(path.join(artifactsDir, "src/Gateway.sol/Gateway.dbg.json"), { buildInfo: "../../build-info/b1.json" });
  writeJson(path.join(artifactsDir, "build-info/b1.json"), buildInfo());
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe("readDeployableArtifact", () => {
  it("returns an artifact with creation bytecode and nothing to link", () => {
    expect(readDeployableArtifact(artifactsDir, ARTIFACT_PATH)).toEqual(artifact());
  });

  it("names unlinked libraries as the reason, not a missing bytecode", () => {
    // What solc emits for a contract using an external library: a placeholder, which fails the hex test too.
    const linked = artifact({
      bytecode: "0x6080__$6bc9ee6acdea08051df0379bdf1e9fbaec$__6080",
      linkReferences: { "src/Lib.sol": { Lib: [{ length: 20, start: 2 }] } },
    });
    writeJson(path.join(artifactsDir, ARTIFACT_PATH), linked);
    expect(() => readDeployableArtifact(artifactsDir, ARTIFACT_PATH)).toThrow(
      `${ARTIFACT_PATH} needs linked libraries, which the Anvil tests do not deploy`
    );
    // The placeholder alone is enough, should linkReferences be missing.
    writeJson(path.join(artifactsDir, ARTIFACT_PATH), { ...linked, linkReferences: undefined });
    expect(() => readDeployableArtifact(artifactsDir, ARTIFACT_PATH)).toThrow(/needs linked libraries/);
  });

  it.each(["0x", "", "0x608", "0x60zz"])("refuses %j as having no creation bytecode", (bytecode) => {
    writeJson(path.join(artifactsDir, ARTIFACT_PATH), artifact({ bytecode }));
    expect(() => readDeployableArtifact(artifactsDir, ARTIFACT_PATH)).toThrow(
      `${ARTIFACT_PATH} has no creation bytecode (abstract contract or interface?)`
    );
  });
});

describe("buildInfoPathOf and describeCompiler", () => {
  it("follow the artifact's .dbg.json to its build-info and describe its settings", () => {
    expect(buildInfoPathOf(artifactsDir, ARTIFACT_PATH)).toBe(path.join(artifactsDir, "build-info/b1.json"));
    expect(describeCompiler(buildInfo())).toBe("solc 0.8.30, viaIR true, optimizer 10000 runs, evm paris");
  });
});

describe("staleSources", () => {
  const stale = () => staleSources(contractsDir, artifact(), buildInfo());

  it("is empty when every source the contract was compiled from is unchanged, whatever else differs", () => {
    // src/Unrelated.sol differs from its compiled text, but Gateway's metadata does not list it.
    expect(stale()).toEqual([]);
  });

  it("names an edited in-repo source", () => {
    write(path.join(contractsDir, "src/Gateway.sol"), "contract Gateway is Lib { error New(); }\n");
    expect(stale()).toEqual(["src/Gateway.sol: changed since the build"]);
  });

  it("names a deleted in-repo source", () => {
    rmSync(path.join(contractsDir, "src/Gateway.sol"));
    expect(stale()).toEqual(["src/Gateway.sol: no longer on disk"]);
  });

  it("compares package files in the copy the build resolves, nearest node_modules first", () => {
    write(path.join(repo, "node_modules", LIB_SOURCE), "contract Lib { uint256 bumped; }\n");
    expect(stale()).toEqual([`${LIB_SOURCE}: changed since the build`]);
    // A copy in contracts/node_modules shadows the hoisted one, as for the build.
    writeJson(path.join(contractsDir, "node_modules/@acme/lib/package.json"), { name: "@acme/lib", version: "1.0.0" });
    write(path.join(contractsDir, "node_modules", LIB_SOURCE), LIB);
    expect(stale()).toEqual([]);
  });

  it("names a package that is no longer installed", () => {
    rmSync(path.join(repo, "node_modules"), { recursive: true });
    expect(stale()).toEqual([expect.stringMatching(/^@acme\/lib\/contracts\/Lib\.sol: @acme\/lib is not installed/)]);
  });

  it("names an artifact whose bytecode is not its build-info's, or which its build-info does not hold", () => {
    expect(staleSources(contractsDir, artifact({ bytecode: "0x6081" }), buildInfo())).toEqual([
      "src/Gateway.sol:Gateway: the artifact's bytecode is not its build-info's",
    ]);
    expect(staleSources(contractsDir, artifact({ contractName: "Other" }), buildInfo())).toEqual([
      "src/Gateway.sol:Other: not in its build-info, or compiled without metadata",
    ]);
  });
});
