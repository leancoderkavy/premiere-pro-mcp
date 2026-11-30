# Tighten an internal pause

Preview a pause using at_seconds/gap_seconds or from_seconds/to_seconds. Slip splits at the start, advances the following source In by the removed duration and shortens its timeline End by the same amount. The earlier piece is unchanged. The resulting tail gap stays explicit; filling it could reveal removed audio. No later clip moves. This handles separate sound with no spare head because no backward source extension is attempted.

Only normal-speed static clips wholly spanning the interval are supported. Every linked partner must participate. Readable source bounds, unlocked tracks and no attached transitions are required; transitions two clips downstream remain unchanged. Ranges crossing an edit refuse before writes. Ripple instead delegates the existing all-sync-locked-track operation, including its frame-rate and transition restrictions.

Apply the single-use preview arguments unchanged. The receipt verifies each piece and untouched clips/transitions. It reports one observed whole-operation undo count when the experimental QE stack provides it; restoration remains unverified. Missing stack advancement yields committed_unverified. Partial or lost replies require inspection, never replay or automatic Undo. Native visual and audible sync checks are pending.
