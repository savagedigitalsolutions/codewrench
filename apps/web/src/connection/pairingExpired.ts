import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";

/**
 * This device's saved pairing was refused (it expired or was ended on the machine) or is missing.
 * That is not "offline": retrying cannot fix it, pairing again can. Only a saved bearer connection
 * can be paired again; a refused CodeWrench Connect or SSH credential keeps its own wording.
 */
export function isPairingExpired(
  environment: Pick<EnvironmentPresentation, "entry" | "connection">,
) {
  return (
    environment.connection.credentialRejected === true &&
    environment.entry.target._tag === "BearerConnectionTarget"
  );
}
