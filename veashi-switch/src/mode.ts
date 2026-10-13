// The app's mode is a build-time constant: `vite build` (default) is the local devnet app, `vite build --mode mainnet`
// is the Base and Arbitrum One app. File presence never selects it, and neither bundle reads the other's config file.
export type AppMode = "devnet" | "mainnet";

export const BUILD_MODE: AppMode = import.meta.env.MODE === "mainnet" ? "mainnet" : "devnet";

/** The configuration file each mode loads at startup (and no other). */
export const CONFIG_FILE: Record<AppMode, string> = { devnet: "devnet.json", mainnet: "mainnet.json" };
