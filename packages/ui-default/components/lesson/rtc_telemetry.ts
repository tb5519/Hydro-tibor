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

// Report what the receiver actually decoded, never the SDP preference or the browser's codec id.
export function receivedAudioCodec(report: RTCStatsReport, previous: ReadonlyMap<string, RTCInboundRtpStreamStats>): 'red' | 'opus' | undefined {
  try {
    const receivers: RTCInboundRtpStreamStats[] = [];
    report.forEach(row => {
      if (row.type === 'inbound-rtp' && !row.isRemote && (row.kind || row.mediaType) === 'audio') receivers.push(row);
    });
    // Browsers may retain idle SSRCs after changing microphones. During a complete stall
    // there is no packet delta, so use the reported codec only for an unambiguous receiver.
    const active = receivers.filter(row => {
      const last = previous.get(row.id);
      return last && last.ssrc === row.ssrc && row.packetsReceived > last.packetsReceived;
    });
    const rows = active.length ? active : receivers;
    if (rows.length !== 1 || !rows[0].codecId) return undefined;
    const codec = report.get(rows[0].codecId);
    if (codec?.type !== 'codec' || typeof codec.mimeType !== 'string') return undefined;
    const mime = codec.mimeType.toLowerCase();
    return mime === 'audio/red' ? 'red' : mime === 'audio/opus' ? 'opus' : undefined;
  } catch { return undefined; } // Optional diagnostics must never interrupt a handoff.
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

interface SetupChecks { atMs: number; measured: number; sent: number; answered: number; received?: number }
const setupChecks = new WeakMap<RTCPeerConnection, { phase: number; sample?: SetupChecks }>();

// An early read covers browsers whose final read doesn't finish before the fallback deadline.
export async function sampleSetupChecks(connection: RTCPeerConnection, elapsedMs: number, includeIncoming = false) {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 8000 || elapsedMs >= 12000 || !connection.localDescription || !connection.remoteDescription) return;
  const phase = elapsedMs >= 11000 ? 2 : 1;
  const readings = setupChecks.get(connection) ?? { phase: 0 };
  if (readings.phase >= phase) return;
  readings.phase = phase;
  setupChecks.set(connection, readings);
  try {
    const report = await connection.getStats();
    const counts: SetupChecks = { atMs: Math.round(elapsedMs), measured: 0, sent: 0, answered: 0 };
    let received = includeIncoming ? 0 : undefined;
    report.forEach(row => {
      if (row.type !== 'candidate-pair' || !Number.isSafeInteger(row.requestsSent) || row.requestsSent < 0
        || !Number.isSafeInteger(row.responsesReceived) || row.responsesReceived < 0) return;
      counts.measured++;
      if (row.requestsSent > 0) counts.sent++;
      if (row.responsesReceived > 0) counts.answered++;
      // An omitted counter on even one measured pair makes the incoming total unknown.
      if (received !== undefined) {
        received = Number.isSafeInteger(row.requestsReceived) && row.requestsReceived >= 0
          ? received + Number(row.requestsReceived > 0) : undefined;
      }
    });
    if (received !== undefined) counts.received = received;
    if (counts.measured && counts.measured <= 65535 && (!readings.sample || counts.atMs > readings.sample.atMs)) {
      readings.sample = counts;
    }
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
  const checks = setupChecks.get(connection)?.sample;
  return { stage, localCandidates: candidateScope(local?.sdp), remoteCandidates: candidateScope(remote?.sdp), ...(checks && { checks }),
    elapsedMs: Math.min(86400000, Math.max(0, Math.round(elapsedMs))) };
}
