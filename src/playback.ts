// How a clip plays its source. A leaf module: the edit path (layout.ts, ops.ts) and the page (transcript, thumbnails) share it.

/** Does a video/audio clip's source run forward at one speed (no reverse, freeze, loop or speed ramp)? Only then does a span of the clip map to one span of its source. */
export const playsForward = (c: { [k: string]: any }) => !c.reverse && !c.freeze && !c.loop && !c.keyframes?.speed;
