/**
 * What the content folder may hold and the daemon may serve. The content folder is the owner's own files on this PC and
 * mostly licensed for personal use only, so the daemon serves a short list and nothing else.
 *
 *   rooms/<name>.glb                         a room, optimised by scripts/content/optimize-room.mjs
 *   characters/athena.<outfit>.vrm           one of the three outfit files; NEVER the base model (athena.base.vrm)
 *   characters/athena.<outfit>.licence.json  the licence summary written by the import (read by the manifest, never served)
 */
export const OUTFITS = ['uniform', 'bathrobe', 'loosejacket'] as const
export type Outfit = (typeof OUTFITS)[number]

export const ROOMS_DIR = 'rooms'
export const CHARACTERS_DIR = 'characters'

/** The one file name pattern a served character may have (lower case, exactly). */
export const CHARACTER_FILE = /^athena\.(uniform|bathrobe|loosejacket)\.vrm$/
export const ROOM_FILE = /^[A-Za-z0-9 ._-]+\.glb$/

export const outfitFile = (o: Outfit): string => `athena.${o}.vrm`
export const outfitLicenceFile = (o: Outfit): string => `athena.${o}.licence.json`
