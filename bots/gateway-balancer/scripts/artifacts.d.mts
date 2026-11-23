/** The fields of a Hardhat artifact the export reads. */
export interface HardhatArtifact {
  contractName: string;
  sourceName: string;
  abi: unknown[];
  bytecode: string;
  linkReferences?: Record<string, unknown>;
}

/** The fields of a Hardhat build-info the export reads. */
export interface HardhatBuildInfo {
  solcVersion: string;
  input: { settings: Record<string, unknown>; sources: Record<string, { content: string }> };
  output: { contracts: Record<string, Record<string, { metadata?: string; evm?: { bytecode?: { object: string } } }>> };
}

export declare function readDeployableArtifact(artifactsDir: string, artifactPath: string): HardhatArtifact;
export declare function buildInfoPathOf(artifactsDir: string, artifactPath: string): string;
export declare function describeCompiler(buildInfo: HardhatBuildInfo): string;
export declare function staleSources(
  contractsDir: string,
  artifact: HardhatArtifact,
  buildInfo: HardhatBuildInfo
): string[];
