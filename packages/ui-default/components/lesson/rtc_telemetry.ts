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
function selectedPath(report: RTCStatsReport): RTCIceCandidatePairStats | undefined {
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
  return pair?.type === 'candidate-pair' ? pair : undefined;
}

export function createDirectPathMeter() {
  let pathId: string | undefined;
  let history: { at: number, rttMs: number }[] = [];
  function reset() { pathId = undefined; history = []; }
  return { reset, sample(report: RTCStatsReport, now: number) {
    const pair = selectedPath(report);
    if (pathId !== pair?.id) { reset(); pathId = pair?.id; }
    const rtt = pair?.currentRoundTripTime;
    if (!pair || !Number.isFinite(rtt) || rtt < 0) return {};
    const rttMs = Math.round(rtt * 1000);
    const protocol = report.get(pair.localCandidateId)?.protocol;
    const pathProtocol: 'tcp' | 'udp' | undefined = protocol === 'udp' || protocol === 'tcp' ? protocol : undefined;
    history = history.filter(sample => now - sample.at <= 60000);
    const recentMinRttMs = history.length ? Math.min(rttMs, ...history.map(sample => sample.rttMs)) : undefined;
    history.push({ at: now, rttMs });
    return { rttMs, recentMinRttMs, pathProtocol };
  } };
}

// The live descriptions include accepted trickle candidates. Keep only their
// types in incident reports; SDP, addresses, ports and ICE credentials stay local.
function candidateScope(sdp = '') {
  if (/^a=candidate:[^\r\n]*\btyp (?:srflx|prflx)\b/im.test(sdp)) return 'mapped';
  if (/^a=candidate:[^\r\n]*\btyp host\b/im.test(sdp)) return 'host';
  return 'none';
}

interface SetupChecks { atMs: number; measured: number; sent: number; answered: number }
const setupChecks = new WeakMap<RTCPeerConnection, SetupChecks | null>();

// A single sample late in a slow handshake. The fallback timer never waits for getStats().
export async function sampleSetupChecks(connection: RTCPeerConnection, elapsedMs: number) {
  if (elapsedMs < 8000 || elapsedMs >= 12000 || setupChecks.has(connection)
    || !connection.localDescription || !connection.remoteDescription) return;
  setupChecks.set(connection, null);
  try {
    const report = await connection.getStats();
    const counts: SetupChecks = { atMs: Math.round(elapsedMs), measured: 0, sent: 0, answered: 0 };
    report.forEach(row => {
      if (row.type !== 'candidate-pair' || !Number.isSafeInteger(row.requestsSent) || row.requestsSent < 0
        || !Number.isSafeInteger(row.responsesReceived) || row.responsesReceived < 0) return;
      counts.measured++;
      if (row.requestsSent > 0) counts.sent++;
      if (row.responsesReceived > 0) counts.answered++;
    });
    if (counts.measured && counts.measured <= 65535) setupChecks.set(connection, counts);
  } catch { /* Some browsers cannot report pair statistics before connecting. */ }
}

export function directSetupSnapshot(connection: RTCPeerConnection, offerer: boolean, elapsedMs: number) {
  const local = connection.localDescription;
  const remote = connection.remoteDescription;
  let stage: 'waiting-offer' | 'making-offer' | 'waiting-answer' | 'making-answer' | 'checking-path' | 'securing-path';
  if (!remote) stage = offerer ? (local ? 'waiting-answer' : 'making-offer') : 'waiting-offer';
  else if (!local) stage = 'making-answer';
  else if (connection.iceConnectionState === 'connected' || connection.iceConnectionState === 'completed') stage = 'securing-path';
  else stage = 'checking-path';
  const checks = setupChecks.get(connection);
  return { stage, localCandidates: candidateScope(local?.sdp), remoteCandidates: candidateScope(remote?.sdp), ...(checks && { checks }),
    elapsedMs: Math.min(86400000, Math.max(0, Math.round(elapsedMs))) };
}
