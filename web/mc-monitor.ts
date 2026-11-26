/** S12: read-only status from the existing DJ page to its explicit local MC embed.
 * Commands stay in the page's existing controls. This creates no audio owner. */
export const MC_MONITOR_PROTOCOL = 'eutonos.music.embed.v1' as const;
export interface McMusicStatus {
  readonly ready: boolean;
  readonly requested: {readonly state: string; readonly genre: string | null; readonly hold: boolean} | null;
  readonly planned: string | null;
  readonly renderer: {readonly state: string; readonly context: string; readonly source: string | null} | null;
}
export function localOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
      url.origin === value && !url.username && !url.password ? url.origin : null;
  } catch { return null; }
}
export function installMcMonitor(read: () => McMusicStatus): () => void {
  const origin = localOrigin(new URL(location.href).searchParams.get('emf_parent') ?? '');
  const session = new URLSearchParams(location.hash.slice(1)).get('emf_session') ?? '';
  if (window.parent === window || !origin || !/^[a-zA-Z0-9-]{32,64}$/.test(session)) return () => {};
  const send = () => {
    // Only the explicit parent receives this small observation; never commands or assets.
    try { window.parent.postMessage({protocol: MC_MONITOR_PROTOCOL, session, status: read()}, origin); }
    catch { /* Optional observer failure must not change playback. */ }
  };
  const timer = window.setInterval(send, 500);
  const dispose = () => { window.clearInterval(timer); };
  window.addEventListener('pagehide', dispose, {once: true});
  send();
  return dispose;
}
