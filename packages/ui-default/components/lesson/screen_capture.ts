import { DIRECT_SCREEN_BOUNDS, directScreenSize } from './screen_direct';

// Drop the docked preview's constraints first. Its current getSettings() may
// report just 640 × 360 even though the user authorized a much larger display.
export async function restoreDirectDesktop(track: MediaStreamTrack) {
  if (!track.applyConstraints) return;
  const frameRate = { ideal: DIRECT_SCREEN_BOUNDS.fps, max: DIRECT_SCREEN_BOUNDS.fps };
  await track.applyConstraints({ frameRate, resizeMode: { ideal: 'none' } } as MediaTrackConstraints);
  const { width, height } = track.getSettings();
  if (!width || !height) return;
  const target = directScreenSize(width, height);
  if (width > target.width || height > target.height) {
    await track.applyConstraints({ frameRate, width: { max: target.width }, height: { max: target.height } });
  }
}
