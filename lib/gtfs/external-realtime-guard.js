function createExternalRealtimeUpdate({gate,isActive,update}) {
  // Check membership after acquiring the gate, since a static swap may be queued.
  return () => gate.realtime(() => isActive() ? update() : undefined);
}
module.exports = {createExternalRealtimeUpdate};
