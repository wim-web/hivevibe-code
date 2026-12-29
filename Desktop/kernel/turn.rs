// Only the export name and proof annotations depend on the build target.
// The host supplies the last issued Turn ID, even after cancellation or a restart.
#[cfg(verus_keep_ghost)]
use vstd::prelude::verus_verify;

#[cfg_attr(verus_keep_ghost, verus_verify)]
mod kernel {
    #[cfg(verus_keep_ghost)]
    use vstd::prelude::*;

    const IDLE: u32 = 0;
    const RUNNING: u32 = 1;
    const ANSWERED: u32 = 2;
    const COMPLETED: u32 = 3;
    const CANCELLED: u32 = 4;
    const FAILED: u32 = 5;

    const START: u32 = 1;
    const UPDATE: u32 = 2;
    const REPLY: u32 = 3;
    const SETTLE: u32 = 4;
    const STOP: u32 = 5;
    const FAIL: u32 = 6;

    // Zero rejects the event without changing the state or authorizing a side effect.
    #[cfg_attr(verus_keep_ghost, verus_spec(next =>
        ensures
            next <= FAILED,
            next != 0 ==> id != 0,
            event != START && (id != last || !(phase == RUNNING || phase == ANSWERED)) ==> next == 0,
            next == RUNNING <==>
                (event == START && id == last + 1 && ((phase == IDLE && last == 0)
                    || (COMPLETED <= phase <= FAILED && last != 0)))
                || (event == UPDATE && phase == RUNNING && id == last && id != 0),
            next == ANSWERED <==> phase == RUNNING && event == REPLY && id == last && id != 0,
            next == COMPLETED <==> phase == ANSWERED && event == SETTLE && id == last && id != 0,
            next == CANCELLED <==> (phase == RUNNING || phase == ANSWERED)
                && event == STOP && id == last && id != 0,
            next == FAILED <==> (phase == RUNNING || phase == ANSWERED)
                && event == FAIL && id == last && id != 0,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn transition(last: u32, phase: u32, id: u32, event: u32) -> u32 {
        if id == 0 {
            return 0;
        }
        if event == START {
            let ready = (phase == IDLE && last == 0)
                || (phase >= COMPLETED && phase <= FAILED && last != 0);
            return if ready && id - 1 == last { RUNNING } else { 0 };
        }
        if id != last || (phase != RUNNING && phase != ANSWERED) {
            return 0;
        }
        match event {
            UPDATE if phase == RUNNING => RUNNING,
            REPLY if phase == RUNNING => ANSWERED,
            SETTLE if phase == ANSWERED => COMPLETED,
            STOP => CANCELLED,
            FAIL => FAILED,
            _ => 0,
        }
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(active =>
        ensures active <==> phase == 1 && last != 0 && id == last,
    ))]
    pub(crate) fn running(last: u32, phase: u32, id: u32) -> bool {
        transition(last, phase, id, UPDATE) == RUNNING
    }

    #[cfg(verus_keep_ghost)]
    verus! {
        fn cancel_then_restart(a: u32, b: u32, late: u32)
            requires a > 0, b == a + 1, late != START,
        {
            let stopped = transition(a, RUNNING, a, STOP);
            let active = transition(a, stopped, b, START);
            assert(active == RUNNING);
            let rejected = transition(b, active, a, late);
            assert(rejected == 0);
            let replied = transition(b, active, b, REPLY);
            let stale_completion = transition(b, replied, a, SETTLE);
            assert(stale_completion == 0);
            let completed = transition(b, replied, b, SETTLE);
            assert(completed == COMPLETED);
        }
    }
}

mod delegation;
