/* Only attach the calculator to a client that supports conditional field writes. */
globalThis.SpeedSlotConnection = Object.freeze({
  available(api, client) {
    return api?.SPEED_SLOT_PROTOCOL === 2 && (!client ||
      (typeof client.getIdentity === 'function' && typeof client.openSpeedCalculatorSlots === 'function'));
  }
});
