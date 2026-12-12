import { waitForEvenAppBridge, OsEventTypeList } from '@evenrealities/even_hub_sdk'
import { initGlasses, handleInput, refresh, dispose, leftForeground, logEvent, devShowConfirm } from './glasses/app.ts'
import { resolveEvent } from './events.ts'
import { initSettingsStore } from './store/settings.ts'
import { mountPhoneUI, runMicSpikeForDev, interruptMicSpike, disposeMicSpike } from './phone/ui.ts'
import { initRecorder, onAudioFrame, disposeRecorder } from './audio/recorder.ts'

const bridge = await waitForEvenAppBridge()

// Dev only (simulator): "#mic=5" runs the mic spike for 5 s without a click. Read before the settings seed clears the hash.
const devMicSeconds = import.meta.env.DEV ? Number(/[#&]mic=(\d+)/.exec(location.hash)?.[1] ?? 0) : 0
// Dev only: with "#mic=", "&compare=<sentence no, 0 for none>" runs the comparison mode.
const devCompareRaw = import.meta.env.DEV ? /[#&]compare=(\d+)/.exec(location.hash)?.[1] : undefined
const devCompare = devCompareRaw === undefined ? null : Number(devCompareRaw)
// Dev only: "#confirm=<urlencoded text>" opens the confirm screen with that text.
const devConfirmText = import.meta.env.DEV ? decodeURIComponent(/[#&]confirm=([^&]+)/.exec(location.hash)?.[1] ?? '') : ''

await initSettingsStore(bridge)
mountPhoneUI(document.querySelector<HTMLDivElement>('#app')!)
await initGlasses(bridge)
// The glasses mic needs the startup page, which initGlasses() has just created.
initRecorder(bridge)
if (devMicSeconds > 0) runMicSpikeForDev(Math.min(devMicSeconds, 30), devCompare)
if (devConfirmText) devShowConfirm(devConfirmText)

let cleanedUp = false
function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
  disposeMicSpike()
  disposeRecorder()
  dispose()
  unsubscribe()
}

const unsubscribe = bridge.onEvenHubEvent(event => {
  // Audio frames carry no sys/text/list channel, so they must be routed before input handling.
  if (event.audioEvent) {
    onAudioFrame(event.audioEvent)
    return
  }
  const resolved = resolveEvent(event)
  if (resolved === null) return
  const eventType = resolved.type
  if (eventType === OsEventTypeList.SYSTEM_EXIT_EVENT || eventType === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
    cleanup()
    return
  }
  if (eventType === OsEventTypeList.FOREGROUND_EXIT_EVENT) {
    // Capture may be interrupted in the background (Even Hub docs); never keep recording or send unattended.
    logEvent('EXIT')
    leftForeground()
    interruptMicSpike('グラスのアプリが背面に移った')
    return
  }
  if (eventType === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
    logEvent('ENTER')
    refresh()
    return
  }
  handleInput(eventType, resolved.source)
})

// The phone screen going dark does NOT stop a recording driven from the glasses: the phone is normally in a
// pocket, the glasses show the state, and nothing is sent without a tap on the confirm screen. Only the
// phone-screen test is interrupted. Coming back, timers may have been frozen, so refresh() re-checks limits.
document.addEventListener('visibilitychange', () => {
  logEvent(document.visibilityState === 'hidden' ? 'hidden' : 'visible')
  if (document.visibilityState === 'hidden') interruptMicSpike('スマホの画面が非表示になった')
  else refresh()
})
window.addEventListener('pagehide', () => interruptMicSpike('スマホの画面が閉じられた'))
window.addEventListener('beforeunload', cleanup)
