const PARTICIPANT_MEDIA_CACHE = "motexture-participant-media-v1";
const objectUrls = new Map<string, string>();

function canUseParticipantCache() {
  return typeof window !== "undefined" && "caches" in window;
}

export async function cacheParticipantMedia(urls: Array<string | null | undefined>) {
  if (!canUseParticipantCache()) return;
  const cache = await window.caches.open(PARTICIPANT_MEDIA_CACHE);
  const pendingUrls = [...new Set(urls.filter((value): value is string => Boolean(value)))];
  let nextIndex = 0;
  const cacheNext = async () => {
    const index = nextIndex;
    nextIndex += 1;
    if (index >= pendingUrls.length) return;
    const url = pendingUrls[index];
    try {
      if (!(await cache.match(url))) {
        const response = await fetch(url, { credentials: "include", cache: "force-cache" });
        if (response.ok && response.status === 200) await cache.put(url, response.clone());
      }
    } catch {
      // Participant-side caching is an optimization; server playback remains the fallback.
    }
    await cacheNext();
  };
  await Promise.all(Array.from({ length: Math.min(2, pendingUrls.length) }, () => cacheNext()));
}

export async function participantCachedMediaUrl(url: string) {
  if (!canUseParticipantCache()) return url;
  const existingObjectUrl = objectUrls.get(url);
  if (existingObjectUrl) return existingObjectUrl;
  try {
    const cached = await (await window.caches.open(PARTICIPANT_MEDIA_CACHE)).match(url);
    if (!cached) return url;
    const objectUrl = URL.createObjectURL(await cached.blob());
    objectUrls.set(url, objectUrl);
    return objectUrl;
  } catch {
    return url;
  }
}
