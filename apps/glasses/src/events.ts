import { OsEventTypeList, type EvenHubEvent } from '@evenrealities/even_hub_sdk'

// protobuf elides default-valued fields and CLICK_EVENT = 0 is the enum default,
// so a present channel with no eventType IS a click (same idiom as navigateven).
function channelEventType(
  channel: { eventType?: OsEventTypeList } | undefined,
): OsEventTypeList | null {
  if (!channel) return null
  return channel.eventType ?? OsEventTypeList.CLICK_EVENT
}

export function resolveEventType(event: EvenHubEvent): OsEventTypeList | null {
  return resolveEvent(event)?.type ?? null
}

/**
 * The event type together with where the input came from (EventSourceType: 1 right temple, 2 ring, 3 left
 * temple). The source is optional in the protocol, so it may be null.
 */
export function resolveEvent(event: EvenHubEvent): { type: OsEventTypeList; source: number | null } | null {
  for (const channel of [event.sysEvent, event.textEvent, event.listEvent]) {
    const type = channelEventType(channel)
    if (type === null) continue
    const raw = (channel as { eventSource?: unknown } | undefined)?.eventSource
    return { type, source: typeof raw === 'number' && raw > 0 ? raw : null }
  }
  return null
}
