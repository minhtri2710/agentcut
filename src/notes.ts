// Every sentence make_shorts and suggest_shorts send back, as a code and its values: CLI and MCP read `message`, the page says the code in its own
// language (ui/i18n.ts). Imports nothing: the page bundles it.
export const NOTES = {
  // suggest_shorts, and what make_shorts says of a short's sound and picture
  no_pause_measurable: "no pause is measurable in this sound (music, noise or nonstop speech): cuts follow word times and may clip a word; listen to each one",
  no_run: "no run of whole sentences is {0}-{1} s long: change min and max",
  start_unmeasured: "start is not in a measured pause: it may clip a word",
  end_unmeasured: "end is not in a measured pause: it may clip a word",
  start_into_sound: "the start is {0} s into measured sound, to leave out the shot before: the first word may lose its beginning",
  end_into_sound: "the end is {0} s before the measured sound stops, to leave out the next shot: the last word may lose its ending",
  shot_after_start: "the source changes shot {0} s after the start: the shot before shows first",
  shot_before_end: "the source changes shot {0} s before the end: the next shot shows",
  picture_dark: "picture dark in {0}% of it",
  picture_overexposed: "picture overexposed in {0}% of it",
  picture_flat: "picture flat in {0}% of it",
  picture_blurry: "picture blurry in {0}% of it",
  ends_unmovable: "no pause is measurable in this sound: the ends were not moved and may clip a word",
  ends_unchecked: "the ends were not checked against sound: the source is not indexed (index_moments assets=[\"{0}\"], then make the short again, or listen to them)",
  start_shot_no_pause: "start is at a shot change but not in a measured pause: it may clip a word",
  end_shot_no_pause: "end is at a shot change but not in a measured pause: it may clip a word",
  start_no_pause_near: "start is not in a measured pause and none is within {0} s: it may clip a word",
  end_no_pause_near: "end is not in a measured pause and none is within {0} s: it may clip a word",
  pauses_leave_nothing: "the pauses near its ends would leave nothing of it: the times are as asked and may clip a word",
  captions_unclear: "no place keeps the captions clear: {0} (look with preview_frame, then move or restyle them)",
  // what the subject follow saw
  follow_saliency: "no face found: followed the most salient region; check the framing with preview_frame and set focus by hand if it is wrong",
  follow_mixed: "a face was found in {0} of {1} samples; the others follow the most salient region",
  follow_mixed_one_empty: "a face was found in {0} of {1} samples; {2} follows the most salient region and {3} found nothing to follow",
  follow_mixed_empty: "a face was found in {0} of {1} samples; {2} follow the most salient region and {3} found nothing to follow",
  face_unsure: "lowest face confidence {0} (under {1}): it may not be a face; check with preview_frame",
  many_faces: "up to {0} faces in frame: following the largest",
  follow_nothing: "nothing to follow was found: the focus stays at the centre",
  shot_blind: "nothing to follow was found in {0} of {1} shots: it is centred",
  shots_blind: "nothing to follow was found in {0} of {1} shots: they are centred",
  // framing and captions of a made short
  framing_same: "the source already has the target shape",
  framing_follow: "the vision engine and face model are here",
  no_uv: "uv, which runs the subject detection, is not installed",
  no_face_model: "the face model is not downloaded (prepare with allow_download=true gets it)",
  follow_failed: "the subject could not be followed: {0}",
  check_failed: "{0}",
  captions_off: "captions off",
  source_silent: "the source has no sound",
  no_saved_words: "no saved words to caption from: run index_moments words=true, then make the short again, or add_captions in it",
  no_saved_words_engine: "no saved words to caption from that the current transcription engine made: run index_moments words=true, then make the short again, or add_captions in it",
  no_word_here: "no saved word falls in this stretch",
  // refusals
  no_spoken_asset: "the project has no video or audio asset",
  passages_stale: "the passages of asset '{0}' are not the ones read: its file or its words changed",
  no_video: "the project has no video asset",
  asset_file_missing: "the file of asset '{0}' is missing: {1}",
  bad_lengths: "lengths must be seconds with 0 < min <= max <= {0}, got min {1}, max {2}",
  asset_silent: "asset '{0}' has no sound, so no spoken words to suggest from",
  not_indexed: "asset '{0}' is not indexed as the file is now",
  no_transcript: "asset '{0}' has no saved transcript",
  no_speech: "no spoken words were heard in asset '{0}'",
  pick_time: "pick {0}: its start and end must both be times",
  pick_outside: "pick {0}: {1}-{2} s is not a stretch of the source (0-{3} s, at least {4} s long)",
  shorts_busy: "shorts are already being made",
  short_not_here: "this editor made no short there",
};
export type NoteCode = keyof typeof NOTES;
export interface Note { code: NoteCode; args: (string | number)[]; message: string }

export const fillNote = (text: string, args: (string | number)[]) => text.replace(/\{(\d+)\}/g, (_, i: string) => String(args[+i] ?? ""));
export const note = (code: NoteCode, ...args: (string | number)[]): Note => ({ code, args, message: fillNote(NOTES[code], args) });
