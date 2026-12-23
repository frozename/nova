// The SDK's stdio transports close themselves when the peer sends more than
// their read-buffer limit without a newline, reporting it through onerror
// just before. That message names only the limit, so it is logged as the
// cause. Other transport errors are not: a JSON parse failure or an
// unknown-message report quotes the offending line, which is request or
// response content.
const READ_BUFFER_OVERFLOW = /^ReadBuffer exceeded maximum size of \d+ bytes$/;

/** The close and error hooks of an MCP `Client` or `Server`. */
export interface TransportPeer {
  onclose?: (() => void) | undefined;
  onerror?: ((error: Error) => void) | undefined;
}

/**
 * Writes one stderr line when `peer`'s transport closes, unless `expected()`
 * returns true at that moment: `nova-mcp: <subject> closed (<cause>);
 * <consequence>`, with the cause present only for a read-buffer overflow.
 * Replaces any `onclose` / `onerror` already set on `peer`.
 */
export function reportTransportClose(
  peer: TransportPeer,
  subject: string,
  consequence: string,
  expected: () => boolean = () => false,
): void {
  let cause: string | undefined;
  peer.onerror = (error): void => {
    if (READ_BUFFER_OVERFLOW.test(error.message)) cause = error.message;
  };
  peer.onclose = (): void => {
    if (expected()) return;
    const detail = cause === undefined ? "" : ` (${cause})`;
    process.stderr.write(`nova-mcp: ${subject} closed${detail}; ${consequence}\n`);
  };
}
