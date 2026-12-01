// The acceptance listener enables sampling only for the click-to-result window.
// Times are durations on the clock of the process executing the measured work.
export type ProfileStage = 'workerInitialization' | 'pngRead' | 'pngDecode' | 'pixelCopy'
  | 'difference' | 'region' | 'ranking' | 'display' | 'workerRoundTrip' | 'resultReady'

export function profileDuration(stage: ProfileStage, ms: number) {
  if (typeof document !== 'undefined' && document.documentElement.hasAttribute('data-pixeltrace-profile')) {
    document.dispatchEvent(new CustomEvent('pixeltrace-profile', {detail: {stage, ms}}))
  }
}

export function profileSync<T>(stage: ProfileStage, action: () => T): T {
  if (typeof document === 'undefined' || !document.documentElement.hasAttribute('data-pixeltrace-profile')) return action()
  const start = performance.now()
  try { return action() }
  finally { profileDuration(stage, performance.now() - start) }
}
