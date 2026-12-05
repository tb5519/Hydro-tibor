// Use the RTP payload counters from this peer, excluding transport headers and control traffic.
// A missing baseline (or a tab waking from sleep) is unknown, distinct from zero traffic.
export function createRtpBitrateMeter() {
  let previous = new Map<string, { bytes: number, at: number }>();
  return {
    reset() { previous.clear(); },
    sample(report: RTCStatsReport, type: 'outbound-rtp' | 'inbound-rtp', kind: 'audio' | 'video') {
      const current = new Map<string, { bytes: number, at: number }>();
      let complete = true;
      let kbps = 0;
      report.forEach((row) => {
        if (row.type !== type || row.isRemote || row.active === false || (row.kind || row.mediaType) !== kind) return;
        const bytes = type === 'outbound-rtp' ? row.bytesSent : row.bytesReceived;
        if (!Number.isFinite(bytes) || bytes < 0 || !Number.isFinite(row.timestamp)) {
          complete = false;
          return;
        }
        const key = `${row.id}:${row.ssrc ?? ''}`;
        const last = previous.get(key);
        current.set(key, { bytes, at: row.timestamp });
        const elapsed = last && row.timestamp - last.at;
        if (!last || !elapsed || elapsed < 0 || elapsed > 5000 || bytes < last.bytes) {
          complete = false;
          return;
        }
        // Bytes * 8 / milliseconds = decimal kilobits per second.
        kbps += (bytes - last.bytes) * 8 / elapsed;
      });
      previous = current;
      return complete && current.size ? Math.round(kbps) : undefined;
    },
  };
}

// max-bundle carries classroom audio and camera on the same ICE path. Only use the
// selected pair or an unambiguous nominated pair when an older browser omits its ID.
export function selectedPathRttMs(report: RTCStatsReport): number | undefined {
  let selectedId: string | undefined;
  let selected: RTCIceCandidatePairStats | undefined;
  let nominated: RTCIceCandidatePairStats | undefined;
  let nominatedCount = 0;
  report.forEach((row) => {
    if (row.type === 'transport' && row.selectedCandidatePairId) selectedId = row.selectedCandidatePairId;
    if (row.type !== 'candidate-pair') return;
    if (row.selected) selected = row;
    if (row.nominated && row.state === 'succeeded') {
      nominated = row;
      nominatedCount++;
    }
  });
  const pair = selectedId ? report.get(selectedId) : selected || (nominatedCount === 1 && nominated);
  const rtt = pair?.currentRoundTripTime;
  return pair?.type === 'candidate-pair' && Number.isFinite(rtt) && rtt >= 0 ? Math.round(rtt * 1000) : undefined;
}
