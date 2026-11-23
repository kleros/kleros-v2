export declare const CONTRACT_SOURCES: readonly string[];
export declare const CONTRACT_PACKAGES: readonly string[];
export declare const RUNTIME_CONTRACTS: readonly (readonly [name: string, artifactPath: string])[];
export declare const TEST_CONTRACTS: readonly (readonly [name: string, artifactPath: string])[];
export declare function installedPackageDir(contractsDir: string, name: string): string;
export declare function installedPackageVersion(contractsDir: string, name: string): string;
export declare function hashContractSources(contractsDir: string): string;
