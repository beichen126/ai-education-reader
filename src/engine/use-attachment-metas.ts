// Loads attachment METADATA (not blobs) for a list of ids, for grouping/display.
import { useEffect, useState } from 'react'
import type { Attachment, StableId } from './types'
import { getAttachments } from './attachment-service'

export function useAttachmentMetas(ids: StableId[]): Attachment[] {
  return useAttachmentMetaState(ids).metas
}

export function useAttachmentMetaState(ids: StableId[]) {
  const [loaded, setLoaded] = useState<{ sig: string; metas: Attachment[] }>({ sig: '', metas: [] })
  const sig = ids.join('|')
  useEffect(() => {
    let alive = true
    void getAttachments(ids).then(
      metas => { if (alive) setLoaded({ sig, metas }) },
      () => { if (alive) setLoaded({ sig, metas: [] }) },
    )
    return () => { alive = false }
    // keyed by the id signature; the array identity changes on every draft update
  }, [sig])
  return { metas: loaded.metas, pending: !!sig && loaded.sig !== sig }
}
