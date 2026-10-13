// Copy shared by the pages and the help dialog, kept as data so a unit test can hold it to the text rules.
import { BUILD_MODE, type AppMode } from "../mode";

/** Patterns no default view of Request or Track may show (case-insensitive); the technical details may. */
export const FORBIDDEN_TEXT: RegExp[] = [
  /Reporter/i,
  /Adapter/i,
  /keeper/i,
  /Kleros ops/i,
  /LightbulbSwitched/i,
  /requestSwitch/i,
  /onMessage/i,
  /createDispute/i,
  /Yaru/i,
  /HomeGateway/i,
  /ForeignGateway/i,
  /KlerosCoreRuler/i,
  /Gateway default/i,
  /Choose my own/i,
  /Waiting for jurors/i,
  /Stuck/i,
  /Nothing was charged/i,
  /Foreign dispute/i,
  /Home dispute/i,
  /On \(1\)/i,
  /Off \(2\)/i,
  /Higher is safer/i,
  /Reading /i,
];

export const AGREEMENT_HINT = "Delivery continues once this many selected oracles report the same message.";

/** Names of the two chains as the pages show them. */
export interface PlaceNames {
  foreign: string;
  home: string;
}

export interface ModeCopy {
  intro: string; // the Request page's lead
  helpStages: { lead: string; rest: string }[];
  helpTerms: { term: string; text: string }[];
  helpNote: string;
  noWallet: string; // connecting without a browser wallet
  gasNote: string; // under the request fee
  routeSuffix: string; // after a chain name on the route cards, the review and the request summary
  routeLead: (names: PlaceNames) => string; // under "Network route"
  routeBadge: { title: string; note: string };
  oraclesLead: (names: PlaceNames) => string; // under "Choose oracles"
  oraclesUnreachable: (names: PlaceNames) => string; // the gateway did not answer
  fallbackPill: string; // the route pill before the configuration loaded
  setupError: { title: string; lead: string }; // the page that replaces the app when the configuration cannot load
  networkDown: { title: string; intro: string; advice: string }; // the unavailable-network callout
}

const DEVNET_COPY: ModeCopy = {
  intro: "Send a request through two local chains, then simulate the court's decision on Track.",
  helpStages: [
    {
      lead: "Send the request.",
      rest: "USDC may first require an approval transaction. Then simulate the court decision on Track.",
    },
    {
      lead: "Oracles carry it to the court.",
      rest: "Each oracle is an independent bridge. The request moves on once enough of them agree, for example 2 of 3.",
    },
    {
      lead: "The court decides.",
      rest: "The decision is On or Off. On this local demo you give the decision yourself from the Track page.",
    },
    {
      lead: "The decision comes back the same way.",
      rest: "The same oracles carry it back, and your bulb switches.",
    },
  ],
  helpTerms: [
    {
      term: "Oracle",
      text: "A bridge (Vea, CCIP, LayerZero, deBridge) that reports a message from one chain on the other.",
    },
    { term: "Agreement needed", text: AGREEMENT_HINT },
    {
      term: "Automatic relay service",
      text: "A local service that delivers messages once enough oracles agree. You never wait on it to pay.",
    },
    {
      term: "Court case",
      text: "The case the request opens on the court's chain. Its ID is shown beside the request ID.",
    },
    {
      term: "Request fee",
      text: "Juror fees plus each oracle's round trip. Network gas is extra and paid in local ETH.",
    },
    {
      term: "tx 0x…",
      text: "A finished step shows its transaction hash. Click it to copy it; the local network has no explorer.",
    },
  ],
  helpNote:
    "Everything here runs on a local demo network: two chains on this machine. Nothing is sent to a public network.",
  noWallet: "No browser wallet found. Install one, or use the test wallet on the local demo.",
  gasNote: "Network gas extra, paid in local ETH",
  routeSuffix: " · Local devnet",
  routeLead: (n) => `The ruling returns to ${n.foreign}. Only this local route is available.`,
  routeBadge: { title: "Local devnet only", note: "No public networks or testnets" },
  oraclesLead: () => "Oracles carry the request and decision between the two local chains.",
  oraclesUnreachable: (n) => `The gateway on ${n.foreign} did not answer. Check the local devnet, then retry.`,
  fallbackPill: "Local devnet",
  setupError: {
    title: "Local network unavailable",
    lead: "This app talks only to contracts on a local two-chain demo network.",
  },
  networkDown: {
    title: "Local network unavailable",
    intro:
      "Transactions are disabled until the local demo network answers. This app never falls back to a public network.",
    advice: "Start it with `yarn workspace @kleros/veashi-switch devnet`, then retry.",
  },
};

const MAINNET_COPY: ModeCopy = {
  intro:
    "Send a request from Base to the court on Arbitrum One, then follow the court's ruling on Track. Fees are paid with real funds.",
  helpStages: [
    {
      lead: "Send the request.",
      rest: "USDC may first require an approval transaction for exactly the request fee. Then follow the request on Track.",
    },
    {
      lead: "Oracles carry it to the court.",
      rest: "Each oracle is an independent bridge. The request moves on once enough of them agree, for example 2 of 3.",
    },
    {
      lead: "The court decides.",
      rest: "The decision is On or Off. The court's ruler gives it from the Track page; everyone else sees when it arrives.",
    },
    {
      lead: "The decision comes back the same way.",
      rest: "The same oracles carry it back, and your bulb switches.",
    },
  ],
  helpTerms: [
    { term: "Oracle", text: "A bridge (CCIP, LayerZero, Axelar) that reports a message from one chain on the other." },
    { term: "Agreement needed", text: AGREEMENT_HINT },
    {
      term: "Hashi executor",
      text: "An external service that delivers a message once enough oracles stored its hash. This app does not run it, so delivery can lag behind the oracles.",
    },
    {
      term: "Court case",
      text: "The case the request opens on the court's chain. Its ID is shown beside the request ID.",
    },
    { term: "Request fee", text: "Juror fees plus each oracle's round trip. Network gas is extra and paid in ETH." },
    { term: "tx 0x…", text: "A finished step shows its transaction hash. Click it to open it on the block explorer." },
  ],
  helpNote: "This app runs on Base and Arbitrum One with real funds. Fees and gas are paid with your own wallet.",
  noWallet: "No browser wallet found. Install a browser wallet to connect.",
  gasNote: "Network gas extra, paid in ETH",
  routeSuffix: "",
  routeLead: (n) => `The ruling returns to ${n.foreign}. Only this route is available.`,
  routeBadge: { title: "Real funds", note: "Base and Arbitrum One mainnet" },
  oraclesLead: (n) => `Oracles carry the request and decision between ${n.foreign} and ${n.home}.`,
  oraclesUnreachable: (n) =>
    `The gateway on ${n.foreign} did not answer. The public RPC may be limiting requests: wait a moment, then retry.`,
  fallbackPill: "Base → Arbitrum One",
  setupError: {
    title: "Mainnet configuration unavailable",
    lead: "This app talks only to the Veashi contracts on Base and Arbitrum One listed in mainnet.json.",
  },
  networkDown: {
    title: "Network unavailable",
    intro: "Transactions are disabled until Base and Arbitrum One answer. This app only ever uses these two networks.",
    advice: "Check your connection and retry. The public RPCs may limit requests: wait a moment before retrying.",
  },
};

export const modeCopy = (mode: AppMode = BUILD_MODE): ModeCopy => (mode === "mainnet" ? MAINNET_COPY : DEVNET_COPY);

// The devnet's copy, as exported before the mainnet mode (the devnet tests and the forbidden-text list read these).
export const REQUEST_INTRO = DEVNET_COPY.intro;
export const HELP_STAGES = DEVNET_COPY.helpStages;
export const HELP_TERMS = DEVNET_COPY.helpTerms;
export const HELP_NOTE = DEVNET_COPY.helpNote;

/** What no default view of the mainnet app may say: the local demo's words ([O9]). */
export const MAINNET_FORBIDDEN_TEXT: RegExp[] = [
  /\blocal\b|devnet|\bdemo\b|test wallet|anvil|yarn|no explorer|sent to a public network|falls back to a public network/i,
];
