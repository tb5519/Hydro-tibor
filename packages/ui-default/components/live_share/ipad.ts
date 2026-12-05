/** iPadOS Safari may request a desktop page and identify itself as a Mac. */
export function isIPad(device: Pick<Navigator, 'userAgent' | 'platform' | 'maxTouchPoints'> = navigator) {
  return /iPad/i.test(device.userAgent) || (device.platform === 'MacIntel' && device.maxTouchPoints > 1);
}
