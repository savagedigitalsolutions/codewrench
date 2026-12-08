export interface PlaybackStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}
interface Pausable {
  pause(): void;
}
const players = new Set<Pausable>();
export function pauseAllVoicePlayback(): void {
  for (const player of players) player.pause();
}
export function registerVoicePlayback(player: Pausable): () => void {
  players.add(player);
  return () => {
    player.pause();
    players.delete(player);
  };
}
export function claimVoicePlayback(player: Pausable): void {
  for (const other of players) if (other !== player) other.pause();
}
export function playbackKey(...parts: string[]) {
  return `portable-voice:${JSON.stringify(parts)}`;
}
export const playbackSpeeds = [1, 1.25, 1.5, 2] as const;
export function readPlaybackNumber(
  storage: PlaybackStorage | undefined,
  key: string,
  fallback: number,
): number {
  try {
    const raw = storage?.getItem(key);
    if (raw === null || raw === undefined) return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  } catch {
    return fallback;
  }
}
