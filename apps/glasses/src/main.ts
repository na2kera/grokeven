import { waitForEvenAppBridge, OsEventTypeList } from '@evenrealities/even_hub_sdk'
import { initGlasses, handleInput, refresh, dispose } from './glasses/app.ts'
import { resolveEventType } from './events.ts'
import { initSettingsStore } from './store/settings.ts'
import { mountPhoneUI, runMicSpikeForDev } from './phone/ui.ts'
import { initRecorder, onAudioFrame, disposeRecorder } from './audio/recorder.ts'

const bridge = await waitForEvenAppBridge()

// Dev only (simulator): "#mic=5" runs the mic spike for 5 s without a click. Read before the settings seed clears the hash.
const devMicSeconds = import.meta.env.DEV ? Number(/[#&]mic=(\d+)/.exec(location.hash)?.[1] ?? 0) : 0

await initSettingsStore(bridge)
mountPhoneUI(document.querySelector<HTMLDivElement>('#app')!)
await initGlasses(bridge)
// The glasses mic needs the startup page, which initGlasses() has just created.
initRecorder(bridge)
if (devMicSeconds > 0) runMicSpikeForDev(Math.min(devMicSeconds, 30))

let cleanedUp = false
function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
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
  const eventType = resolveEventType(event)
  if (eventType === null) return
  if (eventType === OsEventTypeList.SYSTEM_EXIT_EVENT || eventType === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
    cleanup()
    return
  }
  if (eventType === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
    refresh()
    return
  }
  handleInput(eventType)
})

window.addEventListener('beforeunload', cleanup)
