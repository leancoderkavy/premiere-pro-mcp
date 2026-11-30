# Place a temporary source range

Supply source_in_seconds and source_out_seconds together on overwrite_clip, add_to_timeline, insert_from_source or overwrite_from_source. The optional exclusive range applies only to that placement. For add_to_timeline_batch, supply the pair inside each clips entry. Omission retains existing placement behavior. Auto-empty audio selection uses the requested range duration.

The tool reads reliable restoration marks for every receiving media stream before changing marks. Private metadata protects soft subclips whose DOM initially reports the whole file. Temporary marks are read back, the existing placement algorithm runs, and resulting source In/Out, timeline start and duration must agree within half a sequence frame. Every mark is restored in finally, including after a thrown or rejected placement. The receipt reports sourceRange, marksRestored, per-stream restored marks and actual placed ranges. Restoration failure is committed_unverified and requires inspection; a host return value alone cannot make it verified.

Batch insertion preflights all explicit restoration evidence before its first placement and retains each sourceRange receipt under placements. Final batch checks also verify the source range, in addition to the existing strict timeline postconditions.

Existing duplication already uses an explicit source interval; source freeze-frame creates a new still with its own duration. Spot workflows and edit plans keep their reviewed duration/operation contracts rather than acquire implicit top-level source ranges. No active sequence, Source Monitor selection, original media or later placement preferences are silently changed. Native frame/sample rounding, soft-subclip marks and Undo effects still need a disposable scratch check.
