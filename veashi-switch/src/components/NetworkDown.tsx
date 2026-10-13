import React from "react";
import { BUILD_MODE } from "../mode";
import { modeCopy } from "./copy";
import { Callout, LibButton } from "./ui";

const copy = modeCopy(BUILD_MODE).networkDown;

/** The mainnet build shows the error itself in the open: it names the file and the field to fix. */
export const NetworkDown: React.FC<{ error: string; onRetry: () => void }> = ({ error, onRetry }) =>
  BUILD_MODE === "mainnet" ? (
    <Callout tone="err" title={copy.title} data-testid="setup-error">
      <p>{copy.intro}</p>
      <p style={{ marginTop: 8 }}>{copy.advice}</p>
      <p style={{ marginTop: 8 }} data-testid="setup-error-reason">
        {error}
      </p>
      <p style={{ marginTop: 12 }}>
        <LibButton small text="Retry" type="button" onClick={onRetry} data-testid="retry-network" />
      </p>
    </Callout>
  ) : (
    <Callout tone="err" title="Local network unavailable" data-testid="setup-error">
      <p>
        Transactions are disabled until the local demo network answers. This app never falls back to a public network.
      </p>
      <p style={{ marginTop: 8 }}>
        Start it with <code>yarn workspace @kleros/veashi-switch devnet</code>, then retry.
      </p>
      <details style={{ marginTop: 8 }}>
        <summary>Why it failed</summary>
        <p>{error}</p>
      </details>
      <p style={{ marginTop: 12 }}>
        <LibButton small text="Retry" type="button" onClick={onRetry} data-testid="retry-network" />
      </p>
    </Callout>
  );
