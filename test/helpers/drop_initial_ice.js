// Both descriptions arrive, but the first batch of separate ICE messages is lost.
// Strip inline candidates too, so a successful call actually exercises recovery.
module.exports = function dropInitialIce(durationMs = 1500) {
    const attempts = new Map();
    return {
        attempts,
        deliver(sender, packet) {
            if (!attempts.has(packet.attempt)) {
                attempts.set(packet.attempt, { start: Date.now(), dropped: new Set(), replayed: new Set() });
            }
            const attempt = attempts.get(packet.attempt);
            if (packet.kind === 'offer' || packet.kind === 'answer') {
                return { ...packet, sdp: packet.sdp.replace(/^a=(?:candidate:.*|end-of-candidates)\r?\n/gmi, '') };
            }
            if (packet.kind !== 'ice') return packet;
            const key = sender + ' ' + packet.candidate.candidate;
            if (Date.now() - attempt.start < durationMs) {
                attempt.dropped.add(key);
                return null;
            }
            if (attempt.dropped.has(key)) attempt.replayed.add(key);
            return packet;
        },
    };
};
