#[cfg(verus_keep_ghost)]
use vstd::prelude::verus_verify;

#[cfg_attr(verus_keep_ghost, verus_verify)]
mod notes {
    use super::super::{decision, note};
    #[cfg(verus_keep_ghost)]
    use vstd::prelude::*;

    const MISSING: u32 = 0;
    const DECISION: u32 = 1;
    const CANDIDATE: u32 = 2;
    const FORGOTTEN: u32 = 3;

    #[cfg(verus_keep_ghost)]
    const DECIDE: u32 = 1;
    const PROPOSE: u32 = 2;
    #[cfg(verus_keep_ghost)]
    const CONFIRM: u32 = 3;
    #[cfg(verus_keep_ghost)]
    const CORRECT: u32 = 4;
    #[cfg(verus_keep_ghost)]
    const FORGET: u32 = 5;

    const INVALID: u64 = 0;
    const CONFLICT: u64 = 1;
    const RETAINED: u64 = 2;

    #[cfg_attr(verus_keep_ghost, verus_spec(next =>
        ensures
            revision != basis ==> next == CONFLICT,
            next == RETAINED <==> revision == basis && revision > 0
                && status == DECISION && action == PROPOSE,
            next >= 4 ==> revision == basis && next / 4 == revision + 1,
            next >= 4 && action == PROPOSE ==> next % 4 == CANDIDATE
                && (status == MISSING || status == FORGOTTEN),
            next >= 4 && action == FORGET ==> next % 4 == FORGOTTEN
                && (status == DECISION || status == CANDIDATE),
            next >= 4 && (action == DECIDE || action == CONFIRM || action == CORRECT)
                ==> next % 4 == DECISION,
            next >= 4 <==> revision == basis && revision < u32::MAX
                && ((status == MISSING && revision == 0)
                    || (DECISION <= status <= FORGOTTEN && revision > 0))
                && (
                    ((action == DECIDE || action == PROPOSE)
                        && (status == MISSING || status == FORGOTTEN))
                    || (action == CONFIRM && status == CANDIDATE)
                    || ((action == CORRECT || action == FORGET)
                        && (status == DECISION || status == CANDIDATE))
                ),
    ))]
    fn memory_transition(revision: u32, basis: u32, status: u32, action: u32) -> u64 {
        let observed = note::step(0, note::READ, true);
        if revision != basis {
            return if note::step(observed - 1, note::CONFLICT, revision != basis) == 4 {
                CONFLICT
            } else {
                INVALID
            };
        }
        if status > FORGOTTEN || (status == MISSING) != (revision == 0) {
            return INVALID;
        }
        let phase = if status == FORGOTTEN { MISSING } else { status };
        let change = decision::step(phase, action, true);
        if change == 0 || note::step(observed - 1, note::SAVE, revision == basis) != 3 {
            return INVALID;
        }
        if action == PROPOSE && status == DECISION {
            return RETAINED;
        }
        if revision == u32::MAX {
            return INVALID;
        }
        let next = match change {
            2 | 4 => DECISION,
            3 => CANDIDATE,
            5 => FORGOTTEN,
            _ => return INVALID,
        };
        4 * (revision as u64 + 1) + next as u64
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(result =>
        ensures
            (owner == 0 || owner != read_owner || key == 0 || key != read_key) ==> result == INVALID,
            result >= 4 ==> owner != 0 && owner == read_owner && key != 0 && key == read_key
                && revision == basis && result / 4 == revision + 1,
            owner != 0 && owner == read_owner && key != 0 && key == read_key && revision != basis
                ==> result == CONFLICT,
            owner != 0 && owner == read_owner && key != 0 && key == read_key
                && revision == basis && revision == 0 && status == MISSING && action == DECIDE
                ==> result >= 4 && result % 4 == DECISION,
            status == DECISION && action == PROPOSE ==> result < 4,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn memory_commit(
        owner: u32,
        read_owner: u32,
        key: u32,
        read_key: u32,
        revision: u32,
        basis: u32,
        status: u32,
        action: u32,
    ) -> u64 {
        if owner == 0 || owner != read_owner || key == 0 || key != read_key {
            return INVALID;
        }
        memory_transition(revision, basis, status, action)
    }

    #[cfg(verus_keep_ghost)]
    verus! {
        fn confirmed_candidate_survives_tentative_change(revision: u32)
            requires 0 < revision < u32::MAX,
        {
            let confirmed = memory_transition(revision, revision, CANDIDATE, CONFIRM);
            assert(confirmed >= 4);
            let version = (confirmed / 4) as u32;
            let status = (confirmed % 4) as u32;
            let stale = memory_transition(version, revision, status, PROPOSE);
            assert(stale == CONFLICT);
            let tentative = memory_transition(version, version, status, PROPOSE);
            assert(tentative == RETAINED);
        }

        fn forgotten_and_restored_decision_rejects_old_basis(revision: u32)
            requires 0 < revision < u32::MAX - 1,
        {
            let forgotten = memory_transition(revision, revision, DECISION, FORGET);
            assert(forgotten >= 4);
            let tombstone = (forgotten / 4) as u32;
            let restored = memory_transition(tombstone, tombstone, (forgotten % 4) as u32, DECIDE);
            assert(restored >= 4);
            let version = (restored / 4) as u32;
            let status = (restored % 4) as u32;
            assert(status == DECISION && version == revision + 2);
            let stale = memory_transition(version, revision, status, CORRECT);
            assert(stale == CONFLICT);
        }
    }
}
