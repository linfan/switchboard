//! Which service endpoints the user has parked.
//!
//! A leaf module on purpose: `store/settings.ts` imports constants from the REST
//! and transfer layers, so those layers cannot import the store back without a
//! cycle that would leave those constants in the temporal dead zone. The pool
//! already owns the service list and keeps this set current.

import type { ServiceRef } from "../store/types";

/** Thrown instead of dialing a service the user has parked. */
export class ServiceDisabledError extends Error {
  constructor() {
    super("This service is disabled — enable it to connect.");
    this.name = "ServiceDisabledError";
  }
}

const parked = new Set<string>();

/** Endpoint identity: the URL plus the repeater TAG that routes to a worker. */
function endpointKey(url: string, tag?: string): string {
  return `${url.replace(/\/+$/, "")}\u0000${tag ?? ""}`;
}

/** Replace the parked set from the current service list. */
export function setParkedServices(
  services: readonly { url: string; tag?: string; disabled?: boolean }[],
): void {
  parked.clear();
  for (const service of services) {
    if (service.disabled) parked.add(endpointKey(service.url, service.tag));
  }
}

/** Throw when the endpoint this ref addresses is parked. */
export function assertServiceEnabled(service: ServiceRef): void {
  if (parked.has(endpointKey(service.url, service.tag))) {
    throw new ServiceDisabledError();
  }
}
