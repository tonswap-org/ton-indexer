/**
 * The terms of a price alert that the server enforces. One rule notifies at most once per PRICE_ALERT_COOLDOWN_HOURS
 * (shouldNotifyCrossing in the worker); every saved rule and /v1/capabilities report the value, and the web's copy
 * imports it from here. This module is shared with the browser and has no runtime dependencies.
 */
export const PRICE_ALERT_COOLDOWN_HOURS = 24;
export const PRICE_ALERT_COOLDOWN_MS = PRICE_ALERT_COOLDOWN_HOURS * 3_600_000;
